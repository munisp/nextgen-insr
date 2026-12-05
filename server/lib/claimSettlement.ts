/**
 * claimSettlement.ts — 2026-12-01 (W5-B items 1+3)
 *
 * THE single hardened claim-settlement path. Both callers converge here:
 *   - staff router  insuranceWorkflows.settleClaimPayment  (actor: staff)
 *   - journey/parametric activity journey-activities.settleClaimPayment
 *     (actor: system) — previously an unhardened parallel implementation
 *     (float money math, no lock, no TB compensation, no GL outbox, no
 *     deductible/arrears netting, unguarded status flip, TB-before-PG
 *     orphan window). Deleted in favour of this core.
 *
 * Hardening ported from the W3-A/W3-B/L-wave router path:
 *   - claim-keyed idempotency (a claim settles exactly once)
 *   - expected-state guard BEFORE money moves + atomic guarded flip
 *   - server-side amount authority (recorded approvedAmount)
 *   - segregation of duties for STAFF actors (settler ≠ adjudicator,
 *     Keycloak-sub compared, fail-closed provenance)
 *   - beneficiary of record (minor-guardian), caller accounts never honoured
 *   - exact integer-kobo deductible + grace-arrears netting (floor 0)
 *   - Redis distributed lock (fail-closed)
 *   - TigerBeetle leg wrapped in withTbCompensation (PAY-1)
 *   - claim_payout GL intent enqueued atomically (W4-A)
 *   - RBNS reserve closing row
 *
 * W5-B item 1: PRE-SETTLEMENT FRAUD GATE (server/lib/claimFraudGate.ts).
 * A flagged or over-threshold claim is moved to 'investigation' with a
 * claim_workflow_events row + audit log and the settlement throws
 * PRECONDITION_FAILED — no money moves. Scoring outages fail closed.
 *
 * SYSTEM actors (Temporal journeys, parametric engine): SoD provenance is
 * N/A — the compensating controls are the journey auto-adjudication cap
 * (J03_AUTO_ADJUDICATION_CAP_NGN, staff-context only) and verified
 * parametric trigger events. The fraud gate, beneficiary-of-record, kobo
 * netting, lock, TB compensation, GL outbox and guarded flip apply to BOTH
 * actor kinds — there is no longer a weaker second path.
 */
import { TRPCError } from "@trpc/server";
import { desc, eq, and, inArray } from "drizzle-orm";

import {
  auditLog,
  beneficiaries,
  claims,
  claimReserves,
  claimWorkflowEvents,
  fluvioEventLog,
  users,
} from "../../drizzle/schema";
import { claimsPayments } from "../../drizzle/schema.additions";
import { publishInsuranceEvent } from "../daprClient";
import { withClientTransaction } from "../db";
import type { getDb } from "../db";
import { tbCreateTransfer, withTbCompensation } from "../tbClient";
// 2026-12-04 (W33): settlement tri-lock — adjudication evidence + fraud
// clearance + ledger leg are verified as one invariant (./claimsTriLock.ts).
import { assertSettlementLedgerLeg, assertSettlementPreTransferLocks } from "./claimsTriLock";
import { assessClaimForSettlement } from "./claimFraudGate";
import { evaluateGreenLane, loadGreenLaneCapKobo } from "./greenLaneClaims";
import { enqueueGlPostingRaw } from "./glBridge";
import { enqueueOutboxEvent, enqueueOutboxEventRaw } from "./outboxEmit";
import { nairaToKobo, koboToNaira } from "./moneyKobo";
import { acquireLock, releaseLock } from "./redisClient";

type SettlementDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/**
 * Who is settling. "staff" = a human principal via the tRPC router (full
 * SoD). "system" = a server-trusted workflow/engine context (journeys,
 * parametric) — SoD provenance N/A, every other control identical.
 */
export type SettlementActor =
  | { kind: "staff"; userId: number; keycloakSub: string }
  | { kind: "system"; label: string };

export interface SettleClaimPaymentCoreInput {
  claimId: number;
  paymentMethod: string;
  /** Defaults to the deterministic CLM-SETTLE-<claimId>. */
  paymentRef?: string;
  /**
   * Journey/parametric contract (M-wave W1): a caller-supplied amount that
   * disagrees with the recorded adjudicated amount is rejected, never paid.
   */
  expectedApprovedAmount?: number;
  /** Staff-path cross-check: supplied name must match the beneficiary of record. */
  beneficiaryName?: string;
  /** Journey-path contract: a conflicting supplied account is rejected. */
  beneficiaryAccount?: string;
  beneficiaryBank?: string;
  actor: SettlementActor;
  /** Audit label, e.g. "insuranceWorkflows.settleClaimPayment". */
  source: string;
}

export interface SettleClaimPaymentCoreResult {
  replayed: boolean;
  payment: Record<string, unknown>;
  tbTransferId: string | null;
  tbSyncStatus: string;
  payoutKobo: number;
  fraud: { score: number; riskBand: string };
  // 2026-12-04 (W43a): green-lane instant-pay marker. Absent on idempotent
  // replays (no fresh evaluation); present on live settlements.
  greenLane?: { eligible: boolean; reasons: string[] };
}

/** Settleable decision states (mirrors SETTLEABLE_CLAIM_STATUSES). */
const SETTLEABLE_STATES = ["approved", "partially_approved"] as const;

async function emitSettleAudit(
  db: SettlementDb,
  action: string,
  claimId: number,
  actor: SettlementActor,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(auditLog).values({
      action,
      resource: "claim",
      resourceId: String(claimId),
      agentId: actor.kind === "staff" ? actor.userId : null,
      metadata: { ...details, actor: actor.kind === "staff" ? `staff:${actor.userId}` : actor.label },
      createdAt: new Date(),
    });
  } catch {
    // Non-blocking (same contract as insuranceWorkflows.emitAuditLog)
  }
}

async function emitSettleFluvio(
  db: SettlementDb,
  topic: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(fluvioEventLog).values({ topic, payload, processedAt: new Date(), status: "processed" });
    await publishInsuranceEvent(topic, payload);
  } catch {
    // Non-blocking (same contract as insuranceWorkflows.emitFluvioEvent)
  }
}

/**
 * 2026-12-01 (W5-B item 1): fraud hold — move a fraud-blocked claim out of
 * the settleable state into 'investigation' (a real transition into a state
 * that previously had no writer), with workflow event + audit. Atomic guard
 * so a concurrent settle/adjudication cannot race the hold.
 */
async function holdClaimForFraudReview(
  db: SettlementDb,
  input: SettleClaimPaymentCoreInput,
  assessment: { score: number; reason: string; riskBand: string },
): Promise<void> {
  // 2026-12-03 W21: atomic fraud-hold — state + outbox + audit in ONE tx.
  await db.transaction(async (tx) => {
    await tx
      .update(claims)
      .set({
        status: "investigation",
        isFraudSuspected: true,
        fraudScore: assessment.score.toFixed(4),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(claims.id, input.claimId),
          inArray(claims.status, [...SETTLEABLE_STATES]),
        ),
      );
    await tx.insert(claimWorkflowEvents).values({
      claimId: input.claimId,
      eventType: "claim.fraud_hold",
      toStatus: "investigation",
      triggeredBy: input.actor.kind === "staff" ? input.actor.userId : null,
      payload: {
        source: input.source,
        reason: assessment.reason,
        score: assessment.score,
        riskBand: assessment.riskBand,
      },
    });
    // 2026-12-03 W21: outbox insert (throwing) inside tx.
    await enqueueOutboxEvent(tx, {
      aggregateId: String(input.claimId),
      aggregateType: "claim",
      eventType: "claim.fraud_hold",
      topic: "claims-events",
      payload: {
        eventType: "claim.fraud_hold",
        claimId: input.claimId,
        score: assessment.score,
        reason: assessment.reason,
      },
    });
    // 2026-12-03 W21: audit log throws inside tx.
    await tx.insert(auditLog).values({
      action: "CLAIM_FRAUD_HOLD",
      resource: "claim",
      resourceId: String(input.claimId),
      agentId: input.actor.kind === "staff" ? input.actor.userId : null,
      metadata: {
        reason: assessment.reason,
        score: assessment.score,
        riskBand: assessment.riskBand,
        actor: input.actor.kind === "staff" ? `staff:${input.actor.userId}` : input.actor.label,
        source: input.source,
      },
      createdAt: new Date(),
    });
  });
}

export async function settleClaimPaymentCore(
  db: SettlementDb,
  input: SettleClaimPaymentCoreInput,
): Promise<SettleClaimPaymentCoreResult> {
  // F11-3: idempotency is keyed on the CLAIM, not on a caller-supplied
  // (or timestamped) paymentRef — a claim settles exactly once, no
  // matter how many times the caller retries with fresh refs.
  const existingPayment = await db.select().from(claimsPayments)
    .where(eq(claimsPayments.claimId, input.claimId)).limit(1);
  if (existingPayment.length > 0) {
    return {
      replayed: true,
      payment: existingPayment[0] as unknown as Record<string, unknown>,
      tbTransferId: (existingPayment[0] as { tbTransferId?: string | null }).tbTransferId ?? null,
      tbSyncStatus: "replayed",
      payoutKobo: 0,
      fraud: { score: -1, riskBand: "replayed" },
    };
  }

  const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: `Claim ${input.claimId} not found` });
  // Expected-state guard: settlement is only reachable from an approved
  // decision state, before any money moves.
  if (!(SETTLEABLE_STATES as readonly string[]).includes(claim.status)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Claim status '${claim.status}' not approved for settlement` });
  }
  // F11-3: the settled amount comes from the server-side adjudicated
  // claim row — the client cannot name its own payout figure.
  const approvedAmount = Number(claim.approvedAmount ?? NaN);
  if (!Number.isFinite(approvedAmount) || approvedAmount <= 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Claim ${input.claimId} has no recorded approvedAmount — adjudicate the claim before settling it (fail-closed)`,
    });
  }
  // M-wave (W1) journey contract: supplied amount must equal the adjudicated amount.
  if (input.expectedApprovedAmount != null && Number(input.expectedApprovedAmount) !== approvedAmount) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `settleClaimPayment: supplied amount ${input.expectedApprovedAmount} does not match the ` +
        `adjudicated amount ${approvedAmount} for claim ${input.claimId}`,
    });
  }

  // ── 2026-12-01 (W5-B item 1): PRE-SETTLEMENT FRAUD GATE ────────────────
  // Both settle paths score through the real fraud pipeline BEFORE any
  // money moves. Blocked → claim held to 'investigation'; scoring outage →
  // fail-closed throw (no silent settle). Previously the staff path had NO
  // fraud screening at all and the fraud columns were write-only.
  const fraudAssessment = await assessClaimForSettlement(db, claim);
  if (fraudAssessment.decision === "blocked") {
    await holdClaimForFraudReview(db, input, fraudAssessment);
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `Claim ${input.claimId} held for fraud review (${fraudAssessment.reason}) — ` +
        `settlement blocked; claim routed to investigation`,
    });
  }

  // L-wave (L-S-3, 2026-09-19): segregation of duties — the SETTLER must
  // be a different principal than the ADJUDICATOR. Staff actors only: a
  // system (journey/parametric) settlement's compensating controls are the
  // auto-adjudication tier cap and verified trigger events (see header).
  let adjudicatorUserId: number | null = null;
  if (input.actor.kind === "staff") {
    const [decisionEvent] = await db
      .select({ triggeredBy: claimWorkflowEvents.triggeredBy })
      .from(claimWorkflowEvents)
      .where(and(
        eq(claimWorkflowEvents.claimId, input.claimId),
        inArray(claimWorkflowEvents.eventType, ["claim.approved", "claim.partially_approved"]),
      ))
      .orderBy(desc(claimWorkflowEvents.id))
      .limit(1);
    if (decisionEvent?.triggeredBy == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Claim approval provenance is unverifiable (no adjudication event) — settlement refused (fail-closed SoD)",
      });
    }
    adjudicatorUserId = decisionEvent.triggeredBy;
    if (decisionEvent.triggeredBy === input.actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Segregation of duties: the adjudicator cannot settle the same claim",
      });
    }
    const [adjudicator] = await db.select({ keycloakSub: users.keycloakSub })
      .from(users).where(eq(users.id, decisionEvent.triggeredBy)).limit(1);
    if (adjudicator && adjudicator.keycloakSub === input.actor.keycloakSub) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Segregation of duties: the adjudicator cannot settle the same claim (Keycloak identity match)",
      });
    }
  }

  // INS-13: the payout beneficiary resolves from the beneficiaries table,
  // never from caller-supplied free text. A minor beneficiary pays out to
  // the recorded guardian only.
  // L-wave (L-S-3, 2026-09-19): a beneficiary OF RECORD is REQUIRED and the
  // caller-supplied-account fallback is DELETED. Settlement without a
  // beneficiary row fails closed.
  let beneficiaryName = input.beneficiaryName ?? null;
  let beneficiaryAccount: string | null = null;
  const beneficiaryBank = input.beneficiaryBank ?? null;
  const [bene] = await db.select().from(beneficiaries)
    .where(eq(beneficiaries.policyId, claim.policyId))
    .orderBy(desc(beneficiaries.percentage)).limit(1);
  if (!bene) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Policy ${claim.policyId} has no beneficiary of record — settlement refused (fail-closed; caller-supplied accounts are never accepted)`,
    });
  }
  if (bene.isMinor && !bene.guardianName) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Beneficiary is a minor with no guardian on record — assign a guardian before settlement",
    });
  }
  beneficiaryName = bene.isMinor ? (bene.guardianName ?? null) : bene.name;
  beneficiaryAccount = bene.nationalId ?? null;
  if (input.beneficiaryName && input.beneficiaryName !== beneficiaryName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `beneficiaryName '${input.beneficiaryName}' does not match the recorded beneficiary for policy ${claim.policyId}`,
    });
  }
  // M-wave (W1) journey defense-in-depth: a conflicting supplied account is
  // REJECTED. This check applies to SYSTEM (journey/parametric) actors only —
  // the staff router's documented L-S-3 contract IGNORES caller-supplied
  // accounts (the recorded beneficiary is always paid; see
  // stakeholderLCore "the attacker account is ignored").
  if (
    input.actor.kind === "system" &&
    input.beneficiaryAccount &&
    input.beneficiaryAccount !== beneficiaryAccount
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `settleClaimPayment: beneficiaryAccount does not match the recorded beneficiary for policy ${claim.policyId}`,
    });
  }

  // 2026-11-30 (W3-A, item 2): the recorded deductible is subtracted from
  // the payable amount — settlements previously paid approvedAmount in
  // full, ignoring the policy's excess. Exact integer-kobo math.
  const approvedKobo = nairaToKobo(claim.approvedAmount as string);
  const deductibleKobo = nairaToKobo(claim.deductible ?? "0");

  // INS-8: grace-hold claims settle net of the arrears recorded at filing.
  const claimMeta = (claim.metadata ?? {}) as { graceHold?: boolean; arrearsAtFiling?: number };
  const arrearsOffsetKobo = claimMeta.graceHold
    ? nairaToKobo(String(claimMeta.arrearsAtFiling ?? 0))
    : 0;
  const payoutKobo = Math.max(0, approvedKobo - deductibleKobo - arrearsOffsetKobo);
  if (payoutKobo <= 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `Approved amount ${koboToNaira(approvedKobo)} is fully consumed by ` +
        `deductible ${koboToNaira(deductibleKobo)} / arrears ${koboToNaira(arrearsOffsetKobo)} — nothing to settle`,
    });
  }
  const payoutAmount = Number(koboToNaira(payoutKobo));

  // 2026-12-04 (W33): TRI-LOCK locks 1+2 — durable adjudication evidence AND
  // a persisted fraud-gate clearance must BOTH exist before the ledger leg
  // is attempted. Fail-closed: any missing evidence throws, no money moves.
  const triLock = await assertSettlementPreTransferLocks(db, claim);

  // Deterministic ref (no Date.now()): a retried settlement for the same
  // claim converges on the same reference.
  const payRef = input.paymentRef ?? `CLM-SETTLE-${input.claimId}`;

  // Distributed lock to prevent double-payment (fail-closed on Redis
  // outage — see server/lib/redisClient.ts)
  const lockKey = `claim-settle:${input.claimId}`;
  const locked = await acquireLock(lockKey, 30_000);
  if (!locked) throw new TRPCError({ code: "CONFLICT", message: "Settlement already in progress" });

  try {
    // 2026-12-04 (W43a): GREEN LANE evaluation — no control skipped; the
    // marker tells downstream consumers this payout passed every gate
    // comfortably and is eligible for instant-pay UX. Fail-loud on
    // malformed config; absent config = conservative ₦50k default cap.
    const greenLaneCapKobo = await loadGreenLaneCapKobo(db);
    const greenLane = evaluateGreenLane({
      decision: fraudAssessment.decision,
      score: fraudAssessment.score,
      threshold: fraudAssessment.threshold,
      amountKobo: payoutKobo,
      capKobo: greenLaneCapKobo,
    });

    // TigerBeetle: insurer-claims-pool → claimant (CLAIMS_PAYOUTS ledger, code 800)
    const tbReq = {
      debitAccountId: "insurer-claims-pool",
      creditAccountId: `claimant-${claim.claimantId}`,
      amount: payoutKobo, // exact integer kobo (W3-A; was float *100)
      ledger: 4000,
      code: 800,
      ref: payRef,
      txType: "claim_settlement",
    };
    const tbResult = await tbCreateTransfer(tbReq);
    // 2026-12-04 (W33): TRI-LOCK lock 3 — no payout row may exist without a
    // concrete double-entry transfer id.
    const tbTransferId = assertSettlementLedgerLeg(input.claimId, tbResult?.id ?? null);

    // Payment record + claim state flip in ONE real transaction on a
    // single connection (withClientTransaction). The claim flip carries
    // the expected-state guard atomically; the claims_payments.claimId
    // unique index (migration 0053) makes a lost race idempotent instead
    // of a double-pay.
    // PAY-1 (orphan transfer): the TB leg above is committed. If the PG
    // transaction fails, post a compensating reversal (payRef-REV) and
    // rethrow loudly — previously a PG rollback left the TB leg posted.
    const settleResult = await withTbCompensation(input.source, tbReq, () => withClientTransaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO claims_payments
           ("claimId", "paymentRef", amount, currency, "paymentMethod",
            "beneficiaryName", "beneficiaryAccount", "beneficiaryBank",
            status, "tbTransferId", "processedAt", "approvedBy")
         VALUES ($1, $2, $3, 'NGN', $4, $5, $6, $7, 'processed', $8, now(), $9)
         ON CONFLICT ("claimId") DO NOTHING
         RETURNING *`,
        [
          input.claimId,
          payRef,
          String(payoutAmount),
          input.paymentMethod,
          beneficiaryName,
          beneficiaryAccount,
          beneficiaryBank,
          tbTransferId,
          input.actor.kind === "staff" ? input.actor.userId : null,
        ]
      );
      if ((ins.rowCount ?? 0) === 0) {
        // Lost the race: another request settled this claim first —
        // return the winner's payment row (idempotent replay).
        const winner = await client.query(
          `SELECT * FROM claims_payments WHERE "claimId" = $1 LIMIT 1`,
          [input.claimId]
        );
        return { payment: winner.rows[0], replayed: true };
      }
      const flip = await client.query(
        `UPDATE claims
            SET status = 'paid', "paidAmount" = $1, "settlementDate" = now(), "updatedAt" = now()
          WHERE id = $2 AND status IN ('approved', 'partially_approved')
          RETURNING id`,
        [String(payoutAmount), input.claimId]
      );
      if ((flip.rowCount ?? 0) === 0) {
        // Claim moved out of a settleable state between our read and the
        // write — roll back the payment row with the whole transaction.
        throw new TRPCError({
          code: "CONFLICT",
          message: `Claim ${input.claimId} is no longer in a settleable state (concurrent status change)`,
        });
      }
      if (arrearsOffsetKobo > 0) {
        // INS-8: arrears offset consumed — clear the grace arrears ledger.
        await client.query(
          `UPDATE policy_lifecycle_states
              SET "arrearsAmount" = 0, "updatedAt" = now()
            WHERE "policyId" = $1`,
          [claim.policyId]
        );
      }
      // 2026-11-30 (W4-A item 2): claim_payout GL intent enqueued
      // atomically with the settlement transaction (idempotent on the
      // deterministic payRef — replays never double-post).
      await enqueueGlPostingRaw(client, {
        tbRef: payRef,
        transferClass: "claim_payout",
        amountKobo: tbReq.amount,
        memo: `claim ${input.claimId} settlement payout`,
      });

      // 2026-12-03 W21: outbox, reserve, and audit INSIDE the tx.
      // If any of these throw, withTbCompensation posts a TB reversal.
      await enqueueOutboxEventRaw(client, {
        aggregateId: String(input.claimId),
        aggregateType: "claim",
        eventType: "payment.claim_settled",
        topic: "payment-events",
        payload: {
          eventType: "payment.claim_settled",
          claimId: input.claimId,
          amount: payoutAmount,
          arrearsOffset: Number(koboToNaira(arrearsOffsetKobo)),
          deductibleApplied: Number(koboToNaira(deductibleKobo)),
          paymentRef: payRef,
          tigerBeetleRef: tbTransferId,
          // 2026-12-04 (W43a): green-lane marker for instant-pay consumers.
          greenLane: greenLane.eligible,
          greenLaneReasons: greenLane.reasons,
        },
      });
      await client.query(
        `INSERT INTO claim_reserves (claim_id, reserve_amount, reserve_type, reason, set_by)
         VALUES ($1, $2, 'rbns', 'settled_reserve_consumed', $3)`,
        [input.claimId, "0.00", input.actor.kind === "staff" ? input.actor.userId : null]
      );
      // 2026-12-03 W21 cycle-4: camelCase columns must be double-quoted in
      // raw SQL — unquoted resourceId folds to "resourceid" and 42P01/42703s
      // against the real quoted schema (8 integration settlement tests).
      await client.query(
        `INSERT INTO audit_log (action, resource, "resourceId", "agentId", metadata, "createdAt")
         VALUES ($1, $2, $3, $4, $5, now())`,
        [
          "CLAIM_SETTLED",
          "claim",
          String(input.claimId),
          input.actor.kind === "staff" ? input.actor.userId : null,
          JSON.stringify({
            amount: payoutAmount,
            arrearsOffset: Number(koboToNaira(arrearsOffsetKobo)),
            deductibleApplied: Number(koboToNaira(deductibleKobo)),
            paymentRef: payRef,
            tbTransferId,
            fraudScore: fraudAssessment.score,
            adjudicatorUserId,
            // 2026-12-04 (W33): tri-lock evidence persisted with the settlement
            // audit entry — every payout is provably adjudicated + screened.
            trilockEvidence: triLock.lock1AdjudicationEvidence,
            trilockFraudAssessmentId: triLock.lock2FraudAssessmentId,
            greenLane: greenLane.eligible,
            greenLaneReasons: greenLane.reasons,
            greenLaneCapKobo: greenLane.capKobo,
            actor: input.actor.kind === "staff" ? `staff:${input.actor.userId}` : input.actor.label,
            source: input.source,
          }),
        ]
      );

      return { payment: ins.rows[0], replayed: false };
    }));

    return {
      replayed: settleResult.replayed,
      payment: settleResult.payment as Record<string, unknown>,
      tbTransferId,
      tbSyncStatus: tbResult?.syncStatus ?? "pending",
      payoutKobo,
      fraud: { score: fraudAssessment.score, riskBand: fraudAssessment.riskBand },
      // 2026-12-04 (W43a): green-lane marker — eligible payouts qualify for
      // instant-pay UX; reasons are empty when eligible.
      greenLane: { eligible: greenLane.eligible, reasons: greenLane.reasons },
    };
  } finally {
    await releaseLock(lockKey);
  }
}
