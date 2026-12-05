/**
 * claimFraudGate.ts — 2026-12-01 (W5-B item 1)
 *
 * Pre-settlement fraud gate for the claims payout path. Before ANY money
 * moves (staff router or journey/parametric activity), the claim is scored
 * through the REAL in-repo fraud pipeline:
 *
 *   - model: heuristic-v1 (server/lib/claimRiskScorer.ts) — the same
 *     transparent weighted formula + system_config weights the W2-C
 *     mlScoringService uses; weights load FAILS LOUD when unset.
 *   - ledger: every gate evaluation appends a REAL row to
 *     fraud_assessments (migration 0098) and stamps claims."fraudScore",
 *     so the previously write-only fraud columns now drive a control.
 *   - block threshold: system_config key
 *     'claims.fraud.settleBlockThreshold' (seeded by migration 0102),
 *     parsed fail-loud — no hidden magic constant.
 *
 * FAIL-CLOSED CONTRACT (funds path): ANY failure to score — weights config
 * missing/malformed, threshold config missing/malformed, claim/policy rows
 * unreadable — throws PRECONDITION_FAILED and the settlement does NOT
 * proceed. A fraud-scoring outage can never produce a silent settle.
 *
 * A claim is BLOCKED (held for review) when:
 *   1. claims."isFraudSuspected" is already true (flag written by the
 *      journey Ollama/ML checks — previously never read), or
 *   2. the freshly computed heuristic-v1 score >= the configured threshold.
 * Blocking is performed by the caller (claimSettlement.ts), which moves the
 * claim to 'investigation' with a workflow event + audit row.
 */
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { nairaToKobo } from "./moneyKobo";

import { claims, fraudAssessments, policies, systemConfig } from "../../drizzle/schema";
import { cyberRiskAssessments, cyberSurfaceScans } from "../../drizzle/schema.w10a";
import { mediaEvidenceEmbeddings } from "../../drizzle/schema.w10a";
import {
  loadMediaEvidenceUrl,
  MediaEvidenceNotConfiguredError,
  postMediaEvidence,
} from "./mediaEvidenceClient";
import type { getDb } from "../db";
import {
  computeClaimRiskScore,
  loadClaimRiskWeights,
  type ClaimRiskRawFeatures,
} from "./claimRiskScorer";
// W32 (2026-12-03): every gate evaluation is also logged as a bandit record
// for the J23 offline threshold evaluator (best-effort — never blocks settlement).
import { emitFraudDecisionLogged } from "./feedbackEvents";
// W32 (2026-12-03, P2 #18): champion/challenger shadow scoring behind the
// Unleash flag. Shadow semantics ONLY — the challenger signal is computed
// and logged but NEVER alters the gate decision (fail-closed preserved).
import { FeatureFlag, isEnabled } from "../../shared/feature-flags/featureFlags";
import { getFraudRingSignals } from "./fraudGraph";
import { assessProviderBilling, type BillingSignal } from "./providerBillingFraud";

/**
 * Best-effort challenger shadow signal (FalkorDB ring score). Returns null on
 * ANY failure or when the rollout flag is off — the gate decision never
 * depends on this value.
 */
async function challengerShadowScore(claimId: number): Promise<number | null> {
  try {
    if (!isEnabled(FeatureFlag.FRAUD_MODEL_CHALLENGER_ENABLED, undefined, false)) {
      return null;
    }
    const ring = await getFraudRingSignals("default", [`claim-${claimId}`]);
    return Math.min(1, Math.max(0, ring.ringScore));
  } catch {
    return null;
  }
}

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** system_config key holding the settlement block threshold (migration 0102). */
export const SETTLE_FRAUD_THRESHOLD_CONFIG_KEY = "claims.fraud.settleBlockThreshold";

/**
 * W33 (2026-12-04): above this approved-amount cap (kobo), the graph/ring
 * signal is a REQUIRED gate input — a ring-score outage blocks settlement
 * (fail-closed) instead of being skipped, and a ringScore at/above
 * FRAUD_GRAPH_BLOCK_SCORE blocks outright. Below the cap the heuristic gate
 * alone governs (unchanged). Env-tunable; defaults are conservative
 * (₦1,000,000 = 100,000,000 kobo) and documented here, not hidden.
 */
export const FRAUD_GRAPH_REQUIRED_CAP_KOBO = Number(
  process.env.FRAUD_GRAPH_REQUIRED_CAP_KOBO ?? 100_000_000
);

/**
 * 2026-12-05 (W51): media-evidence duplicate screen. When a claim carries
 * audio/video evidence embeddings (W50 media_evidence_embeddings), every one
 * is scored for duplication against OTHER claims' stored embeddings via the
 * real embedding service (cosine similarity). A hit ≥ threshold against a
 * DIFFERENT claim blocks the settlement for human review — re-used media
 * evidence across claims is a structural fraud signal.
 *
 * Fail-closed contract (money path, never pay what we cannot screen):
 *   - claim has NO embeddings → branch skips (documented; embeddings are
 *     recorded only via mediaEvidence.embedAndStore);
 *   - embeddings exist but MEDIA_EVIDENCE_URL is unconfigured → BLOCKED
 *     (evidence was recorded but cannot be screened);
 *   - service error → BLOCKED (media_evidence_screen_failed);
 *   - NO other-claim embeddings to compare → skips honestly (nothing to
 *     duplicate against), never fabricates a screen.
 */
export const MEDIA_DUP_BLOCK_SIMILARITY = Number(
  process.env.MEDIA_DUP_BLOCK_SIMILARITY ?? 0.98
);

async function assessMediaEvidenceDuplication(
  db: GateDb,
  claim: typeof claims.$inferSelect,
): Promise<ClaimFraudAssessment | null> {
  const block = async (reason: string): Promise<ClaimFraudAssessment> => {
    await db.insert(fraudAssessments).values({
      claimId: claim.id,
      policyId: claim.policyId,
      score: "1.00000",
      riskBand: "high",
      modelVersion: "media-evidence-v1",
      features: { mediaEvidenceBlock: true, reason },
    });
    await emitFraudDecisionLogged(db, {
      claimId: claim.id,
      score: 1,
      threshold: MEDIA_DUP_BLOCK_SIMILARITY,
      decision: "blocked",
      modelVersion: "media-evidence-v1",
      features: { mediaEvidenceBlock: true, reason },
    });
    return {
      decision: "blocked",
      reason,
      score: 1,
      riskBand: "high",
      threshold: MEDIA_DUP_BLOCK_SIMILARITY,
      modelType: "media-evidence-v1",
    };
  };

  const own = await db
    .select({ id: mediaEvidenceEmbeddings.id, kind: mediaEvidenceEmbeddings.kind, embedding: mediaEvidenceEmbeddings.embedding })
    .from(mediaEvidenceEmbeddings)
    .where(eq(mediaEvidenceEmbeddings.claimId, claim.id))
    .limit(50);
  if (own.length === 0) return null; // no media evidence recorded — skip honestly

  const others = await db
    .select({ id: mediaEvidenceEmbeddings.id, claimId: mediaEvidenceEmbeddings.claimId, embedding: mediaEvidenceEmbeddings.embedding })
    .from(mediaEvidenceEmbeddings)
    .where(sql`${mediaEvidenceEmbeddings.claimId} <> ${claim.id}`)
    .orderBy(desc(mediaEvidenceEmbeddings.id))
    .limit(500);
  if (others.length === 0) return null; // nothing to duplicate against — honest skip

  let baseUrl: string;
  try {
    baseUrl = loadMediaEvidenceUrl(process.env);
  } catch (err) {
    if (err instanceof MediaEvidenceNotConfiguredError) {
      return block(
        `media_evidence_unscreenable: claim has ${own.length} evidence embedding(s) but the embedding ` +
          "service is not configured (MEDIA_EVIDENCE_URL) — settlement refuses to proceed (fail-closed)"
      );
    }
    throw err;
  }

  const candidates = others.map((o) => o.embedding as number[]);
  for (const e of own) {
    let scored: { hits: Array<{ index: number; similarity: number }> };
    try {
      scored = await postMediaEvidence<{ hits: Array<{ index: number; similarity: number }> }>(
        baseUrl,
        "/score/duplicate",
        { query: e.embedding as number[], candidates, top_k: 5 }
      );
    } catch (err) {
      return block(
        `media_evidence_screen_failed: ${(err as Error).message} — settlement blocked for human review (fail-closed)`
      );
    }
    const hit = scored.hits.find((h) => h.similarity >= MEDIA_DUP_BLOCK_SIMILARITY);
    if (hit) {
      const dup = others[hit.index];
      return block(
        `duplicate media evidence: claim's ${e.kind} embedding matches claim ${dup.claimId} ` +
          `at similarity ${hit.similarity.toFixed(4)} ≥ ${MEDIA_DUP_BLOCK_SIMILARITY}`
      );
    }
  }
  return null;
}
export const FRAUD_GRAPH_BLOCK_SCORE = Number(
  process.env.FRAUD_GRAPH_BLOCK_SCORE ?? 0.8
);

export interface ClaimFraudAssessment {
  decision: "allowed" | "blocked";
  reason: string;
  /** heuristic-v1 score in [0,1]; for a pre-flagged claim the recorded score (or 1). */
  score: number;
  riskBand: "low" | "medium" | "high";
  threshold: number | null;
  modelType: string;
}

/** Validate the configured block threshold. Throws (fail-loud) on malformed. */
export function parseSettleFraudThreshold(raw: string): number {
  const t = Number(raw);
  if (!Number.isFinite(t) || t <= 0 || t > 1) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `settle_fraud_threshold_malformed: system_config '${SETTLE_FRAUD_THRESHOLD_CONFIG_KEY}' ` +
        `must be a number in (0,1] (got '${raw}')`,
    });
  }
  return t;
}

/**
 * Load the settlement block threshold from system_config. FAILS LOUD when
 * unset — the gate never falls back to an embedded default.
 */
export async function loadSettleFraudThreshold(db: GateDb): Promise<number> {
  const [row] = await db
    .select()
    .from(systemConfig)
    .where(eq(systemConfig.key, SETTLE_FRAUD_THRESHOLD_CONFIG_KEY))
    .limit(1);
  if (!row) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `settle_fraud_threshold_unset: system_config '${SETTLE_FRAUD_THRESHOLD_CONFIG_KEY}' is not configured ` +
        `(migration 0102 seeds the documented default) — settlement refuses to score (fail-closed)`,
    });
  }
  return parseSettleFraudThreshold(row.value);
}

/**
 * Extract the real heuristic-v1 features for a claim. Same semantics as
 * mlScoringService.extractClaimFeatures (W2-C) — kept in this lib so the
 * settlement path does not import a router module. Fail-loud on missing
 * policy / unusable premium.
 */
async function extractSettlementFraudFeatures(
  db: GateDb,
  claim: typeof claims.$inferSelect,
): Promise<ClaimRiskRawFeatures> {
  const [policy] = await db
    .select()
    .from(policies)
    .where(eq(policies.id, claim.policyId))
    .limit(1);
  if (!policy) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `claim_policy_missing: claims row ${claim.id} references policies id ${claim.policyId} which does not exist`,
    });
  }
  const claimedAmount = Number(claim.claimedAmount);
  const annualPremium = Number(policy.annualPremium);
  if (!Number.isFinite(annualPremium) || annualPremium <= 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `policy_premium_invalid: policies id ${policy.id} annualPremium is '${policy.annualPremium}' — cannot compute amountToPremiumRatio`,
    });
  }
  const [historyRow] = await db
    .select({ total: count() })
    .from(claims)
    .where(eq(claims.claimantId, claim.claimantId));
  const [fraudRow] = await db
    .select({ total: count() })
    .from(claims)
    .where(
      and(eq(claims.claimantId, claim.claimantId), eq(claims.isFraudSuspected, true)),
    );
  const policyAgeDays =
    policy.startDate && claim.reportedDate
      ? Math.floor((claim.reportedDate.getTime() - policy.startDate.getTime()) / 86_400_000)
      : null;
  return {
    amountToPremiumRatio: claimedAmount / annualPremium,
    claimantHistoryCount: Number(historyRow?.total ?? 0),
    policyAgeDays,
    priorFraudFlag: Number(fraudRow?.total ?? 0) > 0,
  };
}

/**
 * 2026-12-04 (W40): cyber settlement posture check. Cyber underwriting is
 * questionnaire-based and self-reported; W40 added measured surface scans
 * (cyberSurfaceScan.ts) to make it verifiable. A cyber claim is BLOCKED for
 * human review when:
 *   - no scored assessment exists for the policy's tenant, or
 *   - no successful (completed/partial) surface scan exists for the latest
 *     assessment, or
 *   - the latest scan carries a high-severity contradiction (applicant
 *     claimed a control we measured absent), or
 *   - the scan lookup itself fails (fail-closed — never pay what we cannot
 *     verify).
 * Returns a blocked ClaimFraudAssessment, or null when posture is verified
 * (the normal heuristic gate then proceeds).
 *
 * Linkage note: cyber_risk_assessments is keyed by (tenant_id,
 * application_ref) and has no policy FK; cyber is B2B so the tenant's
 * latest assessment is the underwriting record for its cyber policies.
 */
async function assessCyberClaimPosture(
  db: GateDb,
  claim: typeof claims.$inferSelect,
  tenantId: number | null,
): Promise<ClaimFraudAssessment | null> {
  const block = async (reason: string): Promise<ClaimFraudAssessment> => {
    await db.insert(fraudAssessments).values({
      claimId: claim.id,
      policyId: claim.policyId,
      score: "1.00000",
      riskBand: "high",
      modelVersion: "cyber-posture-v1",
      features: { cyberPostureBlock: true, reason },
    });
    await emitFraudDecisionLogged(db, {
      claimId: claim.id,
      score: 1,
      threshold: null,
      decision: "blocked",
      modelVersion: "cyber-posture-v1",
      features: { cyberPostureBlock: true, reason },
    });
    return {
      decision: "blocked",
      reason,
      score: 1,
      riskBand: "high",
      threshold: null,
      modelType: "cyber-posture-v1",
    };
  };

  if (tenantId == null) {
    return block("cyber_posture_unverifiable: policy has no tenantId — cannot locate the underwriting assessment");
  }

  let assessment: typeof cyberRiskAssessments.$inferSelect | undefined;
  let scan: typeof cyberSurfaceScans.$inferSelect | undefined;
  try {
    [assessment] = await db
      .select()
      .from(cyberRiskAssessments)
      .where(eq(cyberRiskAssessments.tenantId, tenantId))
      .orderBy(desc(cyberRiskAssessments.assessedAt))
      .limit(1);
    if (assessment != null) {
      [scan] = await db
        .select()
        .from(cyberSurfaceScans)
        .where(eq(cyberSurfaceScans.assessmentId, assessment.id))
        .orderBy(desc(cyberSurfaceScans.scannedAt))
        .limit(1);
    }
  } catch (err) {
    return block(
      `cyber_posture_lookup_failed: ${(err as Error).message} — settlement refuses to proceed (fail-closed)`
    );
  }

  if (assessment == null || assessment.overallScore == null) {
    return block("cyber_posture_missing: no scored cyber risk assessment exists for this tenant");
  }
  if (scan == null || (scan.status !== "completed" && scan.status !== "partial")) {
    return block(
      `cyber_posture_unmeasured: latest surface scan ${scan ? `status=${scan.status}` : "missing"} — ` +
        "applicant's security posture was never objectively verified"
    );
  }
  const contradictions = (scan.contradictions ?? []) as Array<{ severity?: string; questionId?: string }>;
  const high = contradictions.filter((c) => c.severity === "high");
  if (high.length > 0) {
    return block(
      `cyber_posture_contradicted: ${high.length} high-severity contradiction(s) between questionnaire and ` +
        `measured surface scan (${high.map((c) => c.questionId).join(", ")})`
    );
  }
  return null;
}

/**
 * Score a claim for settlement. Persists a REAL fraud_assessments row and
 * stamps claims."fraudScore" for allowed claims (blocked claims are stamped
 * by the caller's hold path). Any scoring failure throws (fail-closed).
 */
export async function assessClaimForSettlement(
  db: GateDb,
  claim: typeof claims.$inferSelect,
): Promise<ClaimFraudAssessment> {
  // A claim a journey/ML check already flagged is never settled without a
  // human review — the flag is finally READ (was write-only before W5-B).
  if (claim.isFraudSuspected) {
    const flagScore = claim.fraudScore != null ? Number(claim.fraudScore) : 1;
    await emitFraudDecisionLogged(db, {
      claimId: claim.id,
      score: flagScore,
      threshold: null,
      decision: "blocked",
      modelVersion: "flag",
      features: { preExistingFraudFlag: true },
    });
    return {
      decision: "blocked",
      reason: "pre_existing_fraud_flag: claims.isFraudSuspected is true",
      score: flagScore,
      riskBand: "high",
      threshold: null,
      modelType: "flag",
    };
  }

  // Fail-closed scoring: unset weights/threshold throw before any money moves.
  const weights = await loadClaimRiskWeights(db);
  const threshold = await loadSettleFraudThreshold(db);
  const features = await extractSettlementFraudFeatures(db, claim);
  const result = computeClaimRiskScore(features, weights);
  // W32: challenger shadow signal (null unless the rollout flag is on and the
  // graph store answers) — logged, never acted on.
  const shadow = await challengerShadowScore(claim.id);
  const loggedFeatures: Record<string, unknown> = {
    ...result.featureBreakdown,
    ...(shadow != null ? { challengerShadowScore: shadow } : {}),
  };

  // ── W33 (2026-12-04): REQUIRED ring screen for high-value settlements ────
  // Above FRAUD_GRAPH_REQUIRED_CAP_KOBO the graph signal is not optional:
  // unreachable → fail-closed throw; ringScore >= FRAUD_GRAPH_BLOCK_SCORE →
  // blocked. This makes ring-fraud on large payouts structurally unsettable
  // rather than merely observed.
  const approvedKobo = nairaToKobo(claim.approvedAmount as string | number | null);
  if (approvedKobo >= FRAUD_GRAPH_REQUIRED_CAP_KOBO) {
    let ringScore: number;
    try {
      const ring = await getFraudRingSignals("default", [`claim-${claim.id}`]);
      ringScore = Math.min(1, Math.max(0, ring.ringScore));
    } catch (err) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          `fraud_graph_unavailable: claim ${claim.id} approved amount ₦${(approvedKobo / 100).toLocaleString()} ` +
          `is at/above the high-value cap — the ring-signal screen is REQUIRED and the graph store ` +
          `is unreachable (${(err as Error).message}). Settlement refuses to proceed (fail-closed).`,
      });
    }
    loggedFeatures.ringScore = ringScore;
    loggedFeatures.ringScreenRequired = true;
    if (ringScore >= FRAUD_GRAPH_BLOCK_SCORE) {
      await emitFraudDecisionLogged(db, {
        claimId: claim.id,
        score: ringScore,
        threshold: FRAUD_GRAPH_BLOCK_SCORE,
        decision: "blocked",
        modelVersion: "fraud-ring-v1",
        features: loggedFeatures,
      });
      return {
        decision: "blocked",
        reason: `ring screen: ringScore ${ringScore.toFixed(4)} >= ${FRAUD_GRAPH_BLOCK_SCORE} (high-value claim ≥ cap)`,
        score: ringScore,
        riskBand: "high",
        threshold: FRAUD_GRAPH_BLOCK_SCORE,
        modelType: "fraud-ring-v1",
      };
    }
  }

  // ── Vertical-specific settlement screens (W40 cyber, W41 health). One
  // policy lookup feeds both branches.
  //
  // W40 (2026-12-04): cyber claims require measured posture, not a
  // self-reported questionnaire. A cyber policy whose insured never had a
  // successful surface scan — or whose latest scan contradicted the
  // questionnaire at high severity — cannot settle automatically; the
  // claim is blocked for human review. Fail-closed: scan lookup errors
  // block rather than pass.
  const [gatePolicy] = await db
    .select({ coverageType: policies.coverageType, tenantId: policies.tenantId })
    .from(policies)
    .where(eq(policies.id, claim.policyId))
    .limit(1);
  if (gatePolicy?.coverageType === "cyber") {
    const cyberBlock = await assessCyberClaimPosture(db, claim, gatePolicy.tenantId);
    if (cyberBlock != null) return cyberBlock;
  }

  // ── W41 (2026-12-04): health claims are screened for provider billing
  // fraud (duplicate billing, unbundling, over-tariff, preauth mismatch).
  // Any HIGH-severity signal blocks the settlement for human review;
  // medium signals are persisted as open alerts but do not block. Lookup
  // failures throw (fail-closed — provider_billing_lookup_failed).
  if (gatePolicy?.coverageType === "health") {
    let billingSignals: BillingSignal[];
    try {
      billingSignals = await assessProviderBilling(db, claim, gatePolicy.tenantId ?? 0);
    } catch (err) {
      // Fail-closed on money path: we do not settle what we could not screen.
      return {
        decision: "blocked",
        reason: `provider_billing_screen_failed: ${(err as Error).message} — settlement blocked for human review (fail-closed)`,
        score: 1,
        riskBand: "high",
        threshold: null,
        modelType: "provider-billing-v1",
      };
    }
    const highs = billingSignals.filter((s) => s.severity === "high");
    if (highs.length > 0) {
      await db.insert(fraudAssessments).values({
        claimId: claim.id,
        policyId: claim.policyId,
        score: "1.00000",
        riskBand: "high",
        modelVersion: "provider-billing-v1",
        features: { billingSignals: highs.map((h) => h.alertType) },
      });
      await emitFraudDecisionLogged(db, {
        claimId: claim.id,
        score: 1,
        threshold: null,
        decision: "blocked",
        modelVersion: "provider-billing-v1",
        features: { billingSignals: highs.map((h) => ({ type: h.alertType, detail: h.detail })) },
      });
      return {
        decision: "blocked",
        reason:
          `provider billing fraud: ${highs.length} high-severity signal(s): ` +
          highs.map((h) => h.alertType).join(", "),
        score: 1,
        riskBand: "high",
        threshold: null,
        modelType: "provider-billing-v1",
      };
    }
  }

  // ── W51 (2026-12-05): media-evidence duplicate screen — coverage-agnostic,
  // runs for ANY claim that carries W50 evidence embeddings. Blocks when the
  // claim's media evidence duplicates another claim's evidence (fail-closed
  // when the screen cannot run). See assessMediaEvidenceDuplication for the
  // full contract.
  const mediaBlock = await assessMediaEvidenceDuplication(db, claim);
  if (mediaBlock != null) return mediaBlock;

  // Real ledger write (migration 0098) — one row per gate evaluation.
  await db.insert(fraudAssessments).values({
    claimId: claim.id,
    policyId: claim.policyId,
    score: result.score.toFixed(5),
    riskBand: result.riskBand,
    modelVersion: result.modelType,
    features: result.featureBreakdown,
  });

  if (result.score >= threshold) {
    await emitFraudDecisionLogged(db, {
      claimId: claim.id,
      score: result.score,
      threshold,
      decision: "blocked",
      modelVersion: result.modelType,
      features: loggedFeatures,
    });
    return {
      decision: "blocked",
      reason: `heuristic-v1 score ${result.score.toFixed(4)} >= settle block threshold ${threshold}`,
      score: result.score,
      riskBand: result.riskBand,
      threshold,
      modelType: result.modelType,
    };
  }

  await emitFraudDecisionLogged(db, {
    claimId: claim.id,
    score: result.score,
    threshold,
    decision: "allowed",
    modelVersion: result.modelType,
    features: loggedFeatures,
  });

  // Allowed: stamp the claim's (previously write-only) fraud score.
  await db
    .update(claims)
    .set({ fraudScore: result.score.toFixed(4), updatedAt: new Date() })
    .where(eq(claims.id, claim.id));

  return {
    decision: "allowed",
    reason: "score below settle block threshold",
    score: result.score,
    riskBand: result.riskBand,
    threshold,
    modelType: result.modelType,
  };
}
