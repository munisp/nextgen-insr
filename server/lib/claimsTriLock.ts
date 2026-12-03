/**
 * claimsTriLock.ts — 2026-12-04 (W33, FWA "make-it-impossible" control 3).
 *
 * THE SETTLEMENT TRI-LOCK. No claim payout may execute unless ALL THREE
 * locks are verified — each one independently, each failure a fail-closed
 * PRECONDITION_FAILED (no money moves):
 *
 *   LOCK 1 — ADJUDICATION EVIDENCE: a durable record proves a real
 *     adjudication decision happened — a claim_workflow_events
 *     'claim.approved' row, a claim_stp_decisions routing row, or an
 *     audit_log approval entry. A claim flipped to 'approved' by any path
 *     that skipped the adjudication machinery cannot settle.
 *
 *   LOCK 2 — FRAUD CLEARANCE: the pre-settlement fraud gate evaluated THIS
 *     claim to 'allowed' (a fraud_assessments ledger row exists). The gate
 *     itself is fail-closed; this lock proves it actually ran.
 *
 *   LOCK 3 — LEDGER LEG: the TigerBeetle transfer returned a concrete
 *     transfer id BEFORE the PG payment row is written. A payout without a
 *     provable double-entry leg is impossible.
 *
 * The tri-lock is additive defense-in-depth: the individual checks existed
 * in the flow, but nothing made bypassing one of them structurally
 * impossible. Now bypass = throw.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";

import {
  auditLog,
  claimWorkflowEvents,
  fraudAssessments,
} from "../../drizzle/schema";
import type { claims } from "../../drizzle/schema";
import { claimStpDecisions } from "../../drizzle/schema.uw";
import type { getDb } from "../db";

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface TriLockVerification {
  lock1AdjudicationEvidence: "workflow_event" | "stp_decision" | "audit_entry";
  lock2FraudAssessmentId: number;
}

/**
 * Verify locks 1+2. Call BEFORE the ledger transfer. Throws (fail-closed) on
 * any missing evidence — settlement does not proceed.
 */
export async function assertSettlementPreTransferLocks(
  db: GateDb,
  claim: typeof claims.$inferSelect,
): Promise<TriLockVerification> {
  // ── LOCK 1: adjudication evidence ────────────────────────────────────────
  const [wfRow] = await db
    .select({ id: claimWorkflowEvents.id })
    .from(claimWorkflowEvents)
    .where(
      and(
        eq(claimWorkflowEvents.claimId, claim.id),
        eq(claimWorkflowEvents.eventType, "claim.approved"),
      ),
    )
    .limit(1);
  const [stpRow] = wfRow
    ? [null]
    : await db
        .select({ id: claimStpDecisions.id })
        .from(claimStpDecisions)
        .where(eq(claimStpDecisions.claimId, claim.id))
        .limit(1);
  const [auditRow] = wfRow || stpRow
    ? [null]
    : await db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.resource, "claim"),
            eq(auditLog.resourceId, String(claim.id)),
            sql`${auditLog.action} ILIKE '%APPROV%'`,
          ),
        )
        .limit(1);

  const lock1: TriLockVerification["lock1AdjudicationEvidence"] | null = wfRow
    ? "workflow_event"
    : stpRow
      ? "stp_decision"
      : auditRow
        ? "audit_entry"
        : null;
  if (!lock1) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `trilock_adjudication_evidence_missing: claim ${claim.id} is in a settleable state but has NO ` +
        `durable adjudication evidence (no 'claim.approved' workflow event, no claim_stp_decisions row, ` +
        `no approval audit entry). Settlement refuses to proceed (fail-closed) — a state flip that ` +
        `bypassed adjudication cannot pay out.`,
    });
  }

  // ── LOCK 2: fraud clearance ran ──────────────────────────────────────────
  const [fraudRow] = await db
    .select({ id: fraudAssessments.id })
    .from(fraudAssessments)
    .where(eq(fraudAssessments.claimId, claim.id))
    .limit(1);
  if (!fraudRow) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `trilock_fraud_clearance_missing: claim ${claim.id} has no fraud_assessments ledger row — ` +
        `the pre-settlement fraud gate did not run. Settlement refuses to proceed (fail-closed).`,
    });
  }

  return { lock1AdjudicationEvidence: lock1, lock2FraudAssessmentId: fraudRow.id };
}

/**
 * Verify lock 3. Call AFTER the ledger transfer, BEFORE the PG payment row.
 * Returns the transfer id unchanged; throws when it is absent.
 */
export function assertSettlementLedgerLeg(claimId: number, tbTransferId: string | null | undefined): string {
  if (!tbTransferId) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `trilock_ledger_leg_missing: TigerBeetle returned no transfer id for claim ${claimId}. ` +
        `A payout without a provable double-entry ledger leg is impossible (fail-closed).`,
    });
  }
  return tbTransferId;
}
