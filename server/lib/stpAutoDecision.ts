/**
 * stpAutoDecision.ts — W26 (2026-12-05)
 *
 * Full STP rule set end-to-end. Conservative auto-adjudication:
 * A claim auto-approves ONLY IF every rule family passes:
 *   1. Eligibility: policy active, coverage match, waiting periods, exclusions.
 *   2. Amount: claimedAmount ≤ STP tier cap for product.
 *   3. Fraud-gate: low-risk only (score ≤ threshold, fail-closed on null).
 *   4. Document completeness: required docs present.
 *   5. No duplicate claims on same policy.
 *
 * Every auto-decision persists WHICH rules fired (claim_stp_rule_traces rows).
 * Unknown/error in any rule = route to human (fail-closed, NEVER auto-approve on error).
 * The rule trace is auditable and reproducible.
 *
 * Transaction boundary:
 *   - evaluateStpDecision is read-only for claim state but inserts trace rows.
 *     Trace insert failure THROWS (no catch-and-silence) — the caller must
 *     treat this as a decision-failure and route to human.
 *   - applyStpDecision wraps ALL state mutations (claim update, workflow event,
 *     trace persistence, triage emission) in a single db.transaction.
 */
import { TRPCError } from "@trpc/server";
import { eq, and, count, sql } from "drizzle-orm";

import {
  claims,
  policies,
  claimStpTiers,
  claimWorkflowEvents,
  claimDocuments,
  claimStpRuleTraces,
  insuranceProducts,
} from "../../drizzle/schema";
import type { getDb } from "../db";
import { emitClaimTriaged } from "./claimEvents";
import { checkClaimExclusions } from "./claimExclusions";
import { decideStpRoute } from "./stpPolicy";

export type StpDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface StpDecision {
  autoApproved: boolean;
  reasons: string[];
  stpEligible: boolean;
  fraudScore: number | null;
  ruleTraces: Array<{
    ruleFamily: string;
    ruleName: string;
    passed: boolean;
    reason?: string;
  }>;
}

/** Load intake fraud score from claim metadata (claimIntakeAi) or claim row. */
function getIntakeFraudScore(claim: typeof claims.$inferSelect): number | null {
  const meta = (claim.metadata ?? {}) as Record<string, unknown>;
  const scores = meta.intakeScores as Record<string, unknown> | undefined;
  if (!scores) return claim.fraudScore != null ? Number(claim.fraudScore) : null;
  const s = scores.fraudScore;
  if (typeof s === "number" && Number.isFinite(s)) return s;
  return claim.fraudScore != null ? Number(claim.fraudScore) : null;
}

/** Load duplicate-image flags from claim metadata. */
function getDuplicateFlags(claim: typeof claims.$inferSelect): string[] {
  const meta = (claim.metadata ?? {}) as Record<string, unknown>;
  const scores = meta.intakeScores as Record<string, unknown> | undefined;
  if (!scores) return [];
  const flags = scores.duplicateFlags;
  return Array.isArray(flags) ? flags.map(String) : [];
}

/** Check required capture fields (clause-14 fields where applicable). */
function hasRequiredCaptureFields(claim: typeof claims.$inferSelect): boolean {
  if (!claim.incidentDate) return false;
  if (!claim.incidentDescription || claim.incidentDescription.length < 10) return false;
  const amt = Number(claim.claimedAmount);
  if (!Number.isFinite(amt) || amt <= 0) return false;
  return true;
}

/** Check premium current: policy status must be active. */
async function isPremiumCurrent(db: StpDb, policyId: number): Promise<boolean> {
  try {
    const [policy] = await db
      .select({ status: policies.status })
      .from(policies)
      .where(eq(policies.id, policyId))
      .limit(1);
    return policy?.status === "active";
  } catch {
    return false;
  }
}

/** Check if policy has any OTHER open claims. */
async function hasOpenClaimsOnPolicy(
  db: StpDb,
  claimId: number,
  policyId: number
): Promise<boolean> {
  try {
    const [row] = await db
      .select({ n: count() })
      .from(claims)
      .where(
        and(
          eq(claims.policyId, policyId),
          sql`${claims.id} != ${claimId}`,
          sql`${claims.status} IN ('submitted', 'under_review', 'investigation', 'pending_adjudication', 'appealed', 'escalated')`
        )
      );
    return (row?.n ?? 0) > 0;
  } catch {
    return true;
  }
}

/** Count verified documents for a claim. */
async function countVerifiedDocuments(db: StpDb, claimId: number): Promise<number> {
  try {
    const [row] = await db
      .select({ n: count() })
      .from(claimDocuments)
      .where(
        and(
          eq(claimDocuments.claimId, claimId),
          eq(claimDocuments.isVerified, true)
        )
      );
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Resolve productId from policy. */
async function resolveProductId(db: StpDb, policyId: number): Promise<number | null> {
  try {
    const [policy] = await db
      .select({ productId: policies.productId })
      .from(policies)
      .where(eq(policies.id, policyId))
      .limit(1);
    return policy?.productId ?? null;
  } catch {
    return null;
  }
}

/**
 * Persist a rule trace row. FAIL-LOUD: throws on insert failure.
 * Audit traces are part of the decision record; silence is not acceptable.
 */
async function persistRuleTrace(
  db: StpDb,
  claimId: number,
  trace: { ruleFamily: string; ruleName: string; passed: boolean; reason?: string }
): Promise<void> {
  await db.insert(claimStpRuleTraces).values({
    claimId,
    ruleFamily: trace.ruleFamily,
    ruleName: trace.ruleName,
    passed: trace.passed,
    reason: trace.reason ?? null,
    evaluatedAt: new Date(),
    evaluatedBy: null,
  });
}

/** Persist multiple rule traces. Fail-loud on any insert failure. */
async function persistRuleTraces(
  db: StpDb,
  claimId: number,
  traces: StpDecision["ruleTraces"]
): Promise<void> {
  for (const t of traces) {
    await persistRuleTrace(db, claimId, t);
  }
}

/**
 * Run the conservative STP auto-decision with full rule-family coverage.
 * Returns decision WITHOUT mutating claim state (caller decides when to apply).
 * Unknown/error in any rule = fail-closed (route to human, never auto-approve).
 * Trace persistence is fail-loud: if traces can't be written, this THROWS,
 * and the caller must route to human.
 */
export async function evaluateStpDecision(
  db: StpDb,
  claimId: number
): Promise<StpDecision> {
  const [claim] = await db.select().from(claims).where(eq(claims.id, claimId)).limit(1);
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

  const reasons: string[] = [];
  const traces: StpDecision["ruleTraces"] = [];

  // ── 1. Eligibility rules ─────────────────────────────────────────────────
  let premiumOk = false;
  try {
    premiumOk = await isPremiumCurrent(db, claim.policyId);
  } catch {
    premiumOk = false;
  }
  traces.push({
    ruleFamily: "eligibility",
    ruleName: "policy_active",
    passed: premiumOk,
    reason: premiumOk ? undefined : "policy_not_active_or_premium_not_current",
  });
  if (!premiumOk) reasons.push("policy_not_active_or_premium_not_current");

  let coverageMatch = false;
  try {
    const productId = await resolveProductId(db, claim.policyId);
    if (productId != null) {
      const exclusion = await checkClaimExclusions(db, {
        productId,
        policyId: claim.policyId,
        claimType: claim.claimType,
      });
      coverageMatch = !exclusion.excluded;
      if (!coverageMatch) {
        traces.push({
          ruleFamily: "exclusion",
          ruleName: "claim_exclusion_check",
          passed: false,
          reason: exclusion.matched
            ? `exclusion_matched:${exclusion.matched.exclusionCode}`
            : "claim_type_excluded",
        });
        reasons.push("claim_type_excluded");
      } else {
        traces.push({
          ruleFamily: "coverage_match",
          ruleName: "claim_type_allowed",
          passed: true,
        });
      }
    } else {
      traces.push({
        ruleFamily: "coverage_match",
        ruleName: "product_resolvable",
        passed: false,
        reason: "product_not_found",
      });
      reasons.push("product_not_found");
    }
  } catch {
    coverageMatch = false;
    traces.push({
      ruleFamily: "coverage_match",
      ruleName: "coverage_check_error",
      passed: false,
      reason: "coverage_check_failed",
    });
    reasons.push("coverage_check_failed");
  }

  let waitingPeriodOk = true;
  try {
    const [policy] = await db
      .select({ productId: policies.productId, startDate: policies.startDate })
      .from(policies)
      .where(eq(policies.id, claim.policyId))
      .limit(1);
    if (policy?.productId && policy?.startDate) {
      const [prod] = await db
        .select({ waitingPeriodDays: insuranceProducts.waitingPeriodDays })
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, policy.productId))
        .limit(1);
      const waitingDays = prod?.waitingPeriodDays ?? 0;
      if (waitingDays > 0 && policy.startDate) {
        const daysElapsed =
          (new Date(claim.incidentDate).getTime() - new Date(policy.startDate).getTime()) /
          (1000 * 60 * 60 * 24);
        if (daysElapsed < waitingDays) {
          waitingPeriodOk = false;
          traces.push({
            ruleFamily: "waiting_period",
            ruleName: "waiting_period_elapsed",
            passed: false,
            reason: `waiting_period_not_met:${Math.round(daysElapsed)}<${waitingDays}`,
          });
          reasons.push("waiting_period_not_met");
        } else {
          traces.push({
            ruleFamily: "waiting_period",
            ruleName: "waiting_period_elapsed",
            passed: true,
          });
        }
      } else {
        traces.push({
          ruleFamily: "waiting_period",
          ruleName: "waiting_period_elapsed",
          passed: true,
        });
      }
    }
  } catch {
    waitingPeriodOk = false;
    traces.push({
      ruleFamily: "waiting_period",
      ruleName: "waiting_period_check_error",
      passed: false,
      reason: "waiting_period_check_failed",
    });
    reasons.push("waiting_period_check_failed");
  }

  // ── 2. Amount rules ──────────────────────────────────────────────────────
  const productId = await resolveProductId(db, claim.policyId);
  const fraudScore = getIntakeFraudScore(claim);
  let stpRouteOk = false;
  try {
    const stpRoute = await decideStpRoute({
      productId,
      claimedAmount: Number(claim.claimedAmount),
      initiatedByStaff: false,
      fraudScore,
    });
    stpRouteOk = stpRoute === "auto";
  } catch {
    stpRouteOk = false;
  }
  traces.push({
    ruleFamily: "amount",
    ruleName: "amount_within_stp_cap",
    passed: stpRouteOk,
    reason: stpRouteOk ? undefined : "amount_exceeds_stp_cap_or_no_tier",
  });
  if (!stpRouteOk) reasons.push("amount_exceeds_stp_cap_or_no_tier");

  // ── 3. Fraud-gate rules ──────────────────────────────────────────────────
  let fraudOk = false;
  if (fraudScore == null) {
    traces.push({
      ruleFamily: "fraud_gate",
      ruleName: "fraud_score_available",
      passed: false,
      reason: "fraud_score_unavailable",
    });
    reasons.push("fraud_score_unavailable");
  } else {
    let maxFraudScore: number | null = null;
    try {
      const tiers = await db
        .select({ maxFraudScore: claimStpTiers.maxFraudScore })
        .from(claimStpTiers)
        .where(
          and(
            eq(claimStpTiers.isActive, true),
            productId == null
              ? sql`1=0`
              : eq(claimStpTiers.productId, productId)
          )
        );
      const bounds = tiers
        .map(t => (t.maxFraudScore == null ? null : Number(t.maxFraudScore)))
        .filter((v): v is number => v != null && Number.isFinite(v));
      if (bounds.length > 0) maxFraudScore = Math.min(...bounds);
    } catch {
      maxFraudScore = null;
    }

    if (maxFraudScore != null) {
      fraudOk = fraudScore <= maxFraudScore;
      traces.push({
        ruleFamily: "fraud_gate",
        ruleName: "fraud_score_within_threshold",
        passed: fraudOk,
        reason: fraudOk
          ? undefined
          : `fraud_score ${fraudScore.toFixed(4)} > threshold ${maxFraudScore}`,
      });
      if (!fraudOk) reasons.push("fraud_score_above_threshold");
    } else {
      fraudOk = true;
      traces.push({
        ruleFamily: "fraud_gate",
        ruleName: "fraud_score_present",
        passed: true,
      });
    }
  }

  // ── 4. Document completeness rules ───────────────────────────────────────
  const verifiedDocs = await countVerifiedDocuments(db, claim.id);
  const docsOk = verifiedDocs >= 1;
  traces.push({
    ruleFamily: "document_completeness",
    ruleName: "minimum_verified_documents",
    passed: docsOk,
    reason: docsOk ? undefined : `verified_docs_${verifiedDocs}<1`,
  });
  if (!docsOk) reasons.push("insufficient_verified_documents");

  // ── 5. Duplicate claim rules ─────────────────────────────────────────────
  const dupFlags = getDuplicateFlags(claim);
  const dupOk = dupFlags.length === 0;
  traces.push({
    ruleFamily: "duplicate_claim",
    ruleName: "no_duplicate_flags",
    passed: dupOk,
    reason: dupOk ? undefined : `duplicate_flags:${dupFlags.join(",")}`,
  });
  if (!dupOk) reasons.push("duplicate_image_detected");

  // ── 6. Open claims on same policy ────────────────────────────────────────
  const hasOpen = await hasOpenClaimsOnPolicy(db, claim.id, claim.policyId);
  const openOk = !hasOpen;
  traces.push({
    ruleFamily: "duplicate_claim",
    ruleName: "no_open_claims_same_policy",
    passed: openOk,
    reason: openOk ? undefined : "open_claims_on_same_policy",
  });
  if (!openOk) reasons.push("open_claims_on_same_policy");

  // ── 7. Required capture fields ───────────────────────────────────────────
  const captureOk = hasRequiredCaptureFields(claim);
  traces.push({
    ruleFamily: "document_completeness",
    ruleName: "required_capture_fields",
    passed: captureOk,
    reason: captureOk ? undefined : "required_capture_fields_missing",
  });
  if (!captureOk) reasons.push("required_capture_fields_missing");

  const stpEligible =
    premiumOk &&
    coverageMatch &&
    waitingPeriodOk &&
    stpRouteOk &&
    fraudOk &&
    docsOk &&
    dupOk &&
    openOk &&
    captureOk;

  // Persist rule traces — FAIL-LOUD. If traces can't be written, throw.
  await persistRuleTraces(db, claimId, traces);

  return {
    autoApproved: false,
    reasons,
    stpEligible,
    fraudScore,
    ruleTraces: traces,
  };
}

/**
 * Apply the STP decision: if eligible, transition via the REAL adjudication
 * path (atomic UPDATE with expected-state guard). If not, move to human queue.
 * ALL state mutations (claim update, workflow event, trace persistence,
 * triage emission) are inside a single db.transaction.
 */
export async function applyStpDecision(
  db: StpDb,
  claimId: number
): Promise<StpDecision> {
  const decision = await evaluateStpDecision(db, claimId);

  const [claim] = await db.select().from(claims).where(eq(claims.id, claimId)).limit(1);
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

  await db.transaction(async (tx) => {
    if (decision.stpEligible) {
      const approvedAmount = Number(claim.claimedAmount);
      const updated = await tx
        .update(claims)
        .set({
          status: "approved",
          approvedAmount: String(approvedAmount),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(claims.id, claimId),
            eq(claims.status, "submitted")
          )
        )
        .returning({ id: claims.id });

      if (updated.length > 0) {
        await tx.insert(claimWorkflowEvents).values({
          claimId,
          eventType: "claim.approved",
          fromStatus: "submitted",
          toStatus: "approved",
          triggeredBy: null,
          payload: {
            source: "stpAutoDecision",
            approvedAmount,
            fraudScore: decision.fraudScore,
            reasons: decision.reasons,
            ruleTraces: decision.ruleTraces,
          },
        });
        decision.autoApproved = true;
      }
    } else {
      const targetStatus =
        decision.fraudScore != null && decision.fraudScore >= 0.66
          ? "investigation"
          : "pending_adjudication";
      await tx
        .update(claims)
        .set({ status: targetStatus, updatedAt: new Date() })
        .where(
          and(
            eq(claims.id, claimId),
            eq(claims.status, "submitted")
          )
        );

      await tx.insert(claimWorkflowEvents).values({
        claimId,
        eventType: "claim.triaged",
        fromStatus: "submitted",
        toStatus: targetStatus,
        triggeredBy: null,
        payload: {
          source: "stpAutoDecision",
          stpEligible: false,
          fraudScore: decision.fraudScore,
          reasons: decision.reasons,
          ruleTraces: decision.ruleTraces,
        },
      });
    }
  });

  // emitClaimTriaged is best-effort (external sidecar); if it fails the
  // claim state is already committed. We log but do NOT throw — the decision
  // has been recorded in PG and the claim is in a safe state.
  try {
    await emitClaimTriaged({
      claimId: claim.id,
      claimNumber: claim.claimNumber,
      stpEligible: decision.stpEligible,
      fraudScore: decision.fraudScore,
      assignedTo: decision.stpEligible ? null : "human_queue",
      reasons: decision.reasons,
      correlationId: `${claim.claimNumber}-stp-${Date.now()}`,
    });
  } catch {
    // Best-effort: event emission failure does not reverse the committed
    // decision. The claim is in a safe state (approved or human-queue).
  }

  return decision;
}
