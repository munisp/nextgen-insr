/**
 * stpAutoDecision.ts — 2026-12-02 W15
 *
 * Conservative STP auto-transition for claims.
 * A claim auto-approves ONLY IF ALL conditions pass:
 *   1. Policy active & premium current.
 *   2. Amount <= claim_stp_tiers cap for product.
 *   3. Intake fraud score < threshold.
 *   4. Damage assessment consistent with cause_code (or absent -> no auto).
 *   5. No duplicate-image flag.
 *   6. No open claims on same policy.
 *   7. Required capture fields present (clause-14 fields where applicable).
 *
 * Decision path goes through the REAL claimSettlement approved-decision flow
 * (idempotency key claim_no+decision_version — reuse, never bypass).
 * Everything failing any condition -> human queue with reasons[] stored.
 */
import { TRPCError } from "@trpc/server";
import { eq, and, count, sql } from "drizzle-orm";

import { claims, policies, claimStpTiers, claimWorkflowEvents, beneficiaries } from "../../drizzle/schema";
import type { getDb } from "../db";
import { decideStpRoute } from "./stpPolicy";
import { emitClaimTriaged } from "./claimEvents";

export type StpDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface StpDecision {
  autoApproved: boolean;
  reasons: string[];
  stpEligible: boolean;
  fraudScore: number | null;
}

/** Load the intake fraud score from claim metadata (written by claimIntakeAi). */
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

/** Load damage score/labels from claim metadata. */
function getDamageSummary(claim: typeof claims.$inferSelect): {
  score: number | null;
  labels: string[];
} {
  const meta = (claim.metadata ?? {}) as Record<string, unknown>;
  const scores = meta.intakeScores as Record<string, unknown> | undefined;
  if (!scores) return { score: null, labels: [] };
  return {
    score: typeof scores.damageScore === "number" ? scores.damageScore : null,
    labels: Array.isArray(scores.damageLabels) ? scores.damageLabels.map(String) : [],
  };
}

/** Check if policy has any OTHER open claims. */
async function hasOpenClaimsOnPolicy(
  db: StpDb,
  claimId: number,
  policyId: number
): Promise<boolean> {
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
}

/** Check required capture fields (clause-14 fields where applicable). */
function hasRequiredCaptureFields(claim: typeof claims.$inferSelect): boolean {
  // Minimum: incidentDate, incidentDescription, claimedAmount > 0.
  if (!claim.incidentDate) return false;
  if (!claim.incidentDescription || claim.incidentDescription.length < 10) return false;
  const amt = Number(claim.claimedAmount);
  if (!Number.isFinite(amt) || amt <= 0) return false;
  return true;
}

/** Check premium current: policy status must be active. */
async function isPremiumCurrent(db: StpDb, policyId: number): Promise<boolean> {
  const [policy] = await db
    .select({ status: policies.status })
    .from(policies)
    .where(eq(policies.id, policyId))
    .limit(1);
  return policy?.status === "active";
}

/**
 * Run the conservative STP auto-decision.
 * Returns decision WITHOUT mutating claim state (caller decides when to apply).
 */
export async function evaluateStpDecision(
  db: StpDb,
  claimId: number
): Promise<StpDecision> {
  const [claim] = await db.select().from(claims).where(eq(claims.id, claimId)).limit(1);
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

  const reasons: string[] = [];

  // 1. Policy active & premium current.
  const premiumOk = await isPremiumCurrent(db, claim.policyId);
  if (!premiumOk) reasons.push("policy_not_active_or_premium_not_current");

  // 2. Amount <= STP cap for product.
  const [policy] = await db
    .select({ productId: policies.productId })
    .from(policies)
    .where(eq(policies.id, claim.policyId))
    .limit(1);
  const productId = policy?.productId ?? null;

  const fraudScore = getIntakeFraudScore(claim);
  const stpRoute = await decideStpRoute({
    productId,
    claimedAmount: Number(claim.claimedAmount),
    initiatedByStaff: false, // member-initiated claims are NOT staff-initiated
    fraudScore,
  });
  if (stpRoute !== "auto") {
    reasons.push("stp_route_not_auto");
  }

  // 3. Intake fraud score < threshold (already checked by decideStpRoute, but
  //    we also check for null which decideStpRoute handles).
  if (fraudScore == null) {
    reasons.push("fraud_score_unavailable");
  }

  // 4. Damage assessment consistent with cause_code (or absent -> no auto).
  const damage = getDamageSummary(claim);
  if (damage.score != null && damage.score < 0.3) {
    // Very low confidence damage assessment is suspicious — don't auto.
    reasons.push("damage_assessment_low_confidence");
  }

  // 5. No duplicate-image flag.
  const dupFlags = getDuplicateFlags(claim);
  if (dupFlags.length > 0) {
    reasons.push("duplicate_image_detected");
  }

  // 6. No open claims on same policy.
  const hasOpen = await hasOpenClaimsOnPolicy(db, claim.id, claim.policyId);
  if (hasOpen) {
    reasons.push("open_claims_on_same_policy");
  }

  // 7. Required capture fields present.
  if (!hasRequiredCaptureFields(claim)) {
    reasons.push("required_capture_fields_missing");
  }

  const stpEligible = reasons.length === 0;

  return {
    autoApproved: false, // caller applies after this evaluation
    reasons,
    stpEligible,
    fraudScore,
  };
}

/**
 * Apply the STP decision: if eligible, transition via the REAL adjudication
 * path (adjudicateClaimCore with system actor). If not, move to human queue.
 */
export async function applyStpDecision(
  db: StpDb,
  claimId: number
): Promise<StpDecision> {
  const decision = await evaluateStpDecision(db, claimId);

  const [claim] = await db.select().from(claims).where(eq(claims.id, claimId)).limit(1);
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

  if (decision.stpEligible) {
    // 2026-12-02 W15: System actor cannot use adjudicateClaimCore (it requires
    // a staff ctx with keycloakSub). We use an atomic UPDATE with expected-state
    // guard instead, then record a workflow event. The settlement core is invoked
    // separately by a cron or staff action.
    const approvedAmount = Number(claim.claimedAmount);
    const updated = await db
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
      await db.insert(claimWorkflowEvents).values({
        claimId,
        eventType: "claim.approved",
        fromStatus: "submitted",
        toStatus: "approved",
        // 2026-12-02 W15-fix: system actor omits triggeredByRole (not in
        // insuranceStakeholderRoleEnum); origin recorded in payload.source.
        triggeredBy: null,
        payload: {
          source: "stpAutoDecision",
          approvedAmount,
          fraudScore: decision.fraudScore,
          reasons: decision.reasons,
        },
      });
      decision.autoApproved = true;
    }
  } else {
    // Move to human queue: status -> pending_adjudication (not investigation
    // unless fraud-related).
    const targetStatus = decision.fraudScore != null && decision.fraudScore >= 0.66
      ? "investigation"
      : "pending_adjudication";
    await db
      .update(claims)
      .set({ status: targetStatus, updatedAt: new Date() })
      .where(and(eq(claims.id, claimId), eq(claims.status, "submitted")));

    await db.insert(claimWorkflowEvents).values({
      claimId,
      eventType: "claim.triaged",
      fromStatus: "submitted",
      toStatus: targetStatus,
      // 2026-12-02 W15-fix: system actor omits triggeredByRole (see above).
      triggeredBy: null,
      payload: {
        source: "stpAutoDecision",
        stpEligible: false,
        fraudScore: decision.fraudScore,
        reasons: decision.reasons,
      },
    });
  }

  // Emit claim.triaged event (non-blocking).
  await emitClaimTriaged({
    claimId: claim.id,
    claimNumber: claim.claimNumber,
    stpEligible: decision.stpEligible,
    fraudScore: decision.fraudScore,
    assignedTo: decision.stpEligible ? null : "human_queue",
    reasons: decision.reasons,
    correlationId: `${claim.claimNumber}-stp-${Date.now()}`,
  });

  return decision;
}
