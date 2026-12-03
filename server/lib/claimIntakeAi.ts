/**
 * claimIntakeAi.ts — 2026-12-02 W15
 *
 * INTAKE-TIME AI orchestrator (fire-and-flag, async, non-blocking).
 * Triggered after photo attach and/or FNOL submit.
 *
 * (a) cvClaims.assessDamage — service-to-service call (NOT member auth).
 * (b) claimRiskScorer/claimFraudGate at INTAKE (currently settlement-only).
 * (c) duplicate-image detection — calls cv-claims-adjuster phash endpoint.
 * (d) document OCR — wires existing document-ocr-engine.
 *
 * FAIL-CLOSED for money/authz; DEGRADE-NEVER-BLOCK for AI enrichment.
 * AI down -> human queue + flag, filing still succeeds.
 */
import { TRPCError } from "@trpc/server";
import { eq, and, count, sql } from "drizzle-orm";

import {
  claims,
  claimDocuments,
  policies,
  fraudAssessments,
  systemConfig,
  cvDamageAssessments,
} from "../../drizzle/schema";
import type { getDb } from "../db";
import {
  computeClaimRiskScore,
  flagAtNotification,
  loadClaimRiskWeights,
  type ClaimRiskRawFeatures,
} from "./claimRiskScorer";
import { emitClaimIntakeScored } from "./claimEvents";

export type IntakeAiDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface IntakeAiResult {
  fraudScore: number | null;
  damageScore: number | null;
  damageLabels: string[];
  duplicateFlags: string[];
  ocrStatus: string;
  ocrFields: Record<string, string>;
}

// ─── Service discovery helpers (real HTTP calls, no mocks) ──────────────────

const CV_CLAIMS_URL = process.env.CV_CLAIMS_ADJUSTER_URL || "http://cv-claims-adjuster:8099";
const OCR_ENGINE_URL = process.env.DOCUMENT_OCR_ENGINE_URL || "http://document-ocr-engine:8000";

async function callCvAssessDamage(imageUrl: string, claimType: string): Promise<{
  damage_detected: boolean;
  severity: string;
  estimated_repair_cost: number;
  confidence: number;
  damage_areas: Array<Record<string, unknown>>;
} | null> {
  try {
    const res = await fetch(`${CV_CLAIMS_URL}/api/v1/cv/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_url: imageUrl, claim_type: claimType }),
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown as ReturnType<typeof callCvAssessDamage>;
  } catch {
    return null;
  }
}

async function callPhashCheck(imageUrl: string): Promise<{
  phash: string;
  matches: Array<{ claimId: number; docId: number; hammingDistance: number }>;
} | null> {
  try {
    const res = await fetch(`${CV_CLAIMS_URL}/api/v1/cv/phash/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_url: imageUrl }),
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown as ReturnType<typeof callPhashCheck>;
  } catch {
    return null;
  }
}

async function callOcr(imageUrl: string): Promise<{
  fields: Record<string, string>;
  confidence: number;
  fraud_indicators: string[];
  status: string;
} | null> {
  try {
    // The document-ocr-engine exposes /process-document with base64 image.
    // For URL-based images, we first download then base64 encode.
    // Simplified: try the documents router first.
    const res = await fetch(`${OCR_ENGINE_URL}/documents/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_url: imageUrl, document_type: "claim_document" }),
    });
    if (!res.ok) {
      // Fallback to process-document with empty base64 (honest failure)
      return null;
    }
    return (await res.json()) as unknown as ReturnType<typeof callOcr>;
  } catch {
    return null;
  }
}

// ─── Fraud scoring at intake (same heuristic-v1 as settlement) ──────────────

async function extractIntakeFraudFeatures(
  db: IntakeAiDb,
  claim: typeof claims.$inferSelect
): Promise<ClaimRiskRawFeatures> {
  const [policy] = await db
    .select()
    .from(policies)
    .where(eq(policies.id, claim.policyId))
    .limit(1);
  const claimedAmount = Number(claim.claimedAmount);
  const annualPremium = Number(policy?.annualPremium ?? 0);
  const [historyRow] = await db
    .select({ total: count() })
    .from(claims)
    .where(eq(claims.claimantId, claim.claimantId));
  const [fraudRow] = await db
    .select({ total: count() })
    .from(claims)
    .where(and(eq(claims.claimantId, claim.claimantId), eq(claims.isFraudSuspected, true)));
  const policyAgeDays =
    policy?.startDate && claim.reportedDate
      ? Math.floor((claim.reportedDate.getTime() - policy.startDate.getTime()) / 86_400_000)
      : null;
  return {
    amountToPremiumRatio: annualPremium > 0 ? claimedAmount / annualPremium : 0,
    claimantHistoryCount: Number(historyRow?.total ?? 0),
    policyAgeDays,
    priorFraudFlag: Number(fraudRow?.total ?? 0) > 0,
  };
}

/** Score claim at INTAKE (not just settlement). Degrades gracefully. */
export async function scoreClaimAtIntake(
  db: IntakeAiDb,
  claim: typeof claims.$inferSelect
): Promise<{ score: number | null; riskBand: string | null }> {
  try {
    const weights = await loadClaimRiskWeights(db);
    const features = await extractIntakeFraudFeatures(db, claim);
    const result = computeClaimRiskScore(features, weights);
    // 2026-12-04 (W35, Premiere U4/C3): deterministic notification-time hard
    // rules layered on the statistical score. A firing rule stamps
    // isFraudSuspected (same ledger column the photo-authenticity flag uses)
    // so STP cannot straight-through a hard-rule claim.
    const hardDecision = flagAtNotification(features, result.score, 1.1); // score-only flag stays with STP; rules add flags
    // Persist to fraud_assessments (same ledger as settlement path).
    await db.insert(fraudAssessments).values({
      claimId: claim.id,
      policyId: claim.policyId,
      score: result.score.toFixed(5),
      riskBand: result.riskBand,
      modelVersion: result.modelType,
      features: { ...result.featureBreakdown, hardRulesFired: hardDecision.rulesFired },
    });
    // Stamp claim.fraudScore so STP can read it; hard-rule flags stamp
    // isFraudSuspected alongside (audited via the fraud_assessments row).
    await db
      .update(claims)
      .set({
        fraudScore: result.score.toFixed(4),
        ...(hardDecision.rulesFired.length > 0 ? { isFraudSuspected: true } : {}),
        updatedAt: new Date(),
      })
      .where(eq(claims.id, claim.id));
    return { score: result.score, riskBand: result.riskBand };
  } catch {
    // Degrade-never-block: scoring failure -> null score (STP will queue).
    return { score: null, riskBand: null };
  }
}

// ─── Damage assessment trigger (service-to-service, NOT member auth) ────────

export async function assessDamageAtIntake(
  db: IntakeAiDb,
  claim: typeof claims.$inferSelect,
  photoDocs: typeof claimDocuments.$inferSelect[]
): Promise<{ score: number | null; labels: string[] }> {
  if (photoDocs.length === 0) return { score: null, labels: [] };
  // Only motor claims get CV damage assessment (configurable).
  const isMotor = claim.claimType.toLowerCase().includes("motor");
  if (!isMotor) return { score: null, labels: [] };

  let maxConfidence = 0;
  const labels: string[] = [];
  for (const doc of photoDocs) {
    const result = await callCvAssessDamage(doc.fileUrl, "motor");
    if (result) {
      if (result.confidence > maxConfidence) maxConfidence = result.confidence;
      labels.push(result.severity);
      // Store per-image assessment row.
      try {
        await db.insert(cvDamageAssessments).values({
          claimId: claim.id,
          imageUrl: doc.fileUrl,
          damageType: result.severity,
          damageAreas: result.damage_areas as Record<string, unknown>[],
          estimatedRepairCost: result.estimated_repair_cost.toString(),
          confidenceScore: result.confidence.toString(),
          modelVersion: "cv-v1-intake",
          autoApproved: false,
        });
      } catch {
        // Non-blocking storage
      }
    }
  }
  return { score: maxConfidence > 0 ? maxConfidence : null, labels };
}

// ─── Duplicate-image detection ──────────────────────────────────────────────

export async function checkDuplicateImages(
  _db: IntakeAiDb,
  _claim: typeof claims.$inferSelect,
  photoDocs: typeof claimDocuments.$inferSelect[]
): Promise<string[]> {
  const flags: string[] = [];
  for (const doc of photoDocs) {
    const result = await callPhashCheck(doc.fileUrl);
    if (result && result.matches.length > 0) {
      const closeMatch = result.matches.find(m => m.hammingDistance <= 5);
      if (closeMatch) {
        flags.push(
          `duplicate_image: prior claim ${closeMatch.claimId} doc ${closeMatch.docId} (distance ${closeMatch.hammingDistance})`
        );
      }
    }
  }
  return flags;
}

// ─── Document OCR ───────────────────────────────────────────────────────────

export async function runDocumentOcr(
  _db: IntakeAiDb,
  _claim: typeof claims.$inferSelect,
  photoDocs: typeof claimDocuments.$inferSelect[]
): Promise<{ status: string; fields: Record<string, string> }> {
  // OCR on first document only (simplified; real pipeline would batch).
  const target = photoDocs[0];
  if (!target) return { status: "no_document", fields: {} };
  const result = await callOcr(target.fileUrl);
  if (!result) {
    return { status: "ocr_unavailable", fields: {} };
  }
  if (result.confidence < 0.6 || result.fraud_indicators.length > 0) {
    return {
      status: "ocr_low_confidence",
      fields: result.fields,
    };
  }
  return { status: "ocr_extracted", fields: result.fields };
}

// ─── Main orchestrator (fire-and-flag) ──────────────────────────────────────

export async function runClaimIntakeAi(
  db: IntakeAiDb,
  claimId: number
): Promise<IntakeAiResult> {
  const [claim] = await db.select().from(claims).where(eq(claims.id, claimId)).limit(1);
  if (!claim) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
  }

  const photoDocs = await db
    .select()
    .from(claimDocuments)
    .where(eq(claimDocuments.claimId, claimId))
    .limit(50);

  // Run in parallel where independent.
  const [fraudResult, damageResult, duplicateFlags, ocrResult] = await Promise.all([
    scoreClaimAtIntake(db, claim),
    assessDamageAtIntake(db, claim, photoDocs),
    checkDuplicateImages(db, claim, photoDocs),
    runDocumentOcr(db, claim, photoDocs),
  ]);

  // Build and store intake_scores metadata on claim (additive).
  const intakeScores: Record<string, unknown> = {
    scoredAt: new Date().toISOString(),
    fraudScore: fraudResult.score,
    fraudRiskBand: fraudResult.riskBand,
    damageScore: damageResult.score,
    damageLabels: damageResult.labels,
    duplicateFlags,
    ocrStatus: ocrResult.status,
    ocrFields: ocrResult.fields,
  };

  const [existing] = await db
    .select({ metadata: claims.metadata })
    .from(claims)
    .where(eq(claims.id, claimId))
    .limit(1);
  const meta = (existing?.metadata ?? {}) as Record<string, unknown>;
  meta.intakeScores = intakeScores;
  await db
    .update(claims)
    .set({ metadata: meta, updatedAt: new Date() })
    .where(eq(claims.id, claimId));

  // ── 2026-12-04 (W33): PHOTO/DOCUMENT AUTHENTICITY IS A HARD CONTROL ─────
  // Previously duplicate-image and OCR fraud-indicator findings were only
  // metadata. Now they flip claims."isFraudSuspected" — which the settlement
  // fraud gate (claimFraudGate.ts) reads fail-closed — with a real
  // claim.fraud.flagged workflow event + audit entry. Reused or forged
  // evidence makes a claim structurally unsettleable until a human clears it.
  const authenticityViolations = [
    ...duplicateFlags,
    ...(ocrResult.status === "ocr_low_confidence"
      ? [`ocr_fraud_indicators_or_low_confidence: status=${ocrResult.status}`]
      : []),
  ];
  if (authenticityViolations.length > 0 && !claim.isFraudSuspected) {
    await db
      .update(claims)
      .set({ isFraudSuspected: true, updatedAt: new Date() })
      .where(eq(claims.id, claim.id));
    try {
      const { claimWorkflowEvents, auditLog } = await import("../../drizzle/schema");
      await db.insert(claimWorkflowEvents).values({
        claimId: claim.id,
        eventType: "claim.fraud.flagged",
        toStatus: claim.status,
        triggeredBy: null,
        payload: { source: "photo_authenticity_gate", violations: authenticityViolations },
      });
      await db.insert(auditLog).values({
        action: "CLAIM_PHOTO_AUTHENTICITY_FLAG",
        resource: "claim",
        resourceId: String(claim.id),
        agentId: null,
        metadata: { violations: authenticityViolations },
        createdAt: new Date(),
      });
    } catch (auditErr) {
      // The isFraudSuspected flip above is the control; audit is best-effort.
      console.warn(`[claimIntakeAi] authenticity audit failed: ${(auditErr as Error).message}`);
    }
  }

  // Emit event (non-blocking).
  await emitClaimIntakeScored({
    claimId: claim.id,
    claimNumber: claim.claimNumber,
    fraudScore: fraudResult.score,
    damageScore: damageResult.score,
    duplicateFlags,
    ocrStatus: ocrResult.status,
    correlationId: `${claim.claimNumber}-intake-${Date.now()}`,
  });

  return {
    fraudScore: fraudResult.score,
    damageScore: damageResult.score,
    damageLabels: damageResult.labels,
    duplicateFlags,
    ocrStatus: ocrResult.status,
    ocrFields: ocrResult.fields,
  };
}
