/**
 * claimRecoveries.ts — W26 (2026-12-05)
 *
 * Real recoveries ledger: subrogation, salvage, third-party.
 * - Record recovery against a claim (fail-closed: claim must exist).
 * - Link to GL posting intent via glBridge (enqueueGlPosting).
 * - Net against claim incurred (reserve reduction).
 * - Admin surface: record → review → approve → post.
 * - Recovery against non-existent claim = rejected.
 *
 * Transaction boundary: EVERY mutation + outbox + GL intent is inside
 * db.transaction — a failure in any step rolls back ALL state changes.
 * No mocks on production paths.
 */
import { TRPCError } from "@trpc/server";
import { eq, and, desc, sql } from "drizzle-orm";

import {
  claims,
  claimRecoveries,
  claimReserves,
} from "../../drizzle/schema";
import type { getDb } from "../db";
import { enqueueGlPosting } from "./glBridge";
import { nairaToKobo } from "./moneyKobo";
import { enqueueOutboxEvent } from "./outboxEmit";

export type RecoveryDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface RecordRecoveryInput {
  claimId: number;
  recoveryType: "salvage" | "subrogation" | "third_party";
  amount: number;
  currency?: string;
  thirdParty?: string;
  notes?: string;
  recordedBy: number;
}

export interface ApproveRecoveryInput {
  recoveryId: number;
  approvedBy: number;
}

/** Record a recovery against a claim. Fail-closed: claim must exist.
 *  Insert + outbox event are atomic (single db.transaction). */
export async function recordRecovery(
  db: RecoveryDb,
  input: RecordRecoveryInput
) {
  const [claim] = await db
    .select({ policyId: claims.policyId })
    .from(claims)
    .where(eq(claims.id, input.claimId))
    .limit(1);
  if (!claim) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Recovery rejected: claim ${input.claimId} does not exist`,
    });
  }

  const amtStr = String(input.amount);

  return db.transaction(async (tx) => {
    const [rec] = await tx
      .insert(claimRecoveries)
      .values({
        claimId: input.claimId,
        policyId: claim.policyId,
        recoveryType: input.recoveryType,
        amount: amtStr,
        currency: input.currency ?? "NGN",
        status: "recorded",
        thirdParty: input.thirdParty ?? null,
        notes: input.notes ?? null,
        recordedBy: input.recordedBy,
      })
      .returning();

    await enqueueOutboxEvent(tx, {
      aggregateId: String(input.claimId),
      aggregateType: "claim",
      eventType: "claim.recovery_recorded",
      topic: "claims-events",
      payload: {
        eventType: "claim.recovery_recorded",
        claimId: input.claimId,
        recoveryId: rec.id,
        recoveryType: input.recoveryType,
        amount: input.amount,
        currency: input.currency ?? "NGN",
      },
    });

    return rec;
  });
}

/**
 * Approve a recovery and enqueue GL posting intent.
 * Status flow: recorded → approved.
 * Recovery nets against claim incurred by reducing the RBNS reserve.
 * ALL steps (update, reserve insert, GL, outbox) are atomic inside db.transaction.
 */
export async function approveRecovery(
  db: RecoveryDb,
  input: ApproveRecoveryInput
) {
  const [rec] = await db
    .select()
    .from(claimRecoveries)
    .where(eq(claimRecoveries.id, input.recoveryId))
    .limit(1);
  if (!rec) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Recovery ${input.recoveryId} not found`,
    });
  }
  if (rec.status !== "recorded") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Recovery ${input.recoveryId} status '${rec.status}' cannot be approved (expected 'recorded')`,
    });
  }

  return db.transaction(async (tx) => {
    const now = new Date();
    const approved = await tx
      .update(claimRecoveries)
      .set({
        status: "approved",
        approvedBy: input.approvedBy,
        approvedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(claimRecoveries.id, input.recoveryId),
          eq(claimRecoveries.status, "recorded")
        )
      )
      .returning();
    if (approved.length === 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `Recovery ${input.recoveryId} was concurrently modified`,
      });
    }

    // Net against claim incurred: reduce RBNS reserve by recovery amount.
    const recoveryKobo = nairaToKobo(String(rec.amount));
    await tx.insert(claimReserves).values({
      claimId: rec.claimId,
      reserveAmount: String((recoveryKobo / 100) * -1),
      reserveType: "rbns",
      reason: `recovery_net_${rec.recoveryType}`,
      setBy: input.approvedBy,
      movementType: "recovery_net",
      priorAmount: null,
      actorId: input.approvedBy,
    });

    // GL posting intent: debit recovery receivable / credit claims reserve.
    const glRef = `RECOVERY-${rec.id}`;
    await enqueueGlPosting(tx, {
      tbRef: glRef,
      transferClass: "recovery_posting",
      amountKobo: recoveryKobo,
      memo: `Recovery ${rec.recoveryType} for claim ${rec.claimId}`,
    });

    await enqueueOutboxEvent(tx, {
      aggregateId: String(rec.claimId),
      aggregateType: "claim",
      eventType: "claim.recovery_approved",
      topic: "claims-events",
      payload: {
        eventType: "claim.recovery_approved",
        claimId: rec.claimId,
        recoveryId: rec.id,
        recoveryType: rec.recoveryType,
        amount: Number(rec.amount),
        approvedBy: input.approvedBy,
      },
    });

    return approved[0];
  });
}

/** List recoveries for a claim, newest first. */
export async function listRecoveriesForClaim(db: RecoveryDb, claimId: number) {
  return db
    .select()
    .from(claimRecoveries)
    .where(eq(claimRecoveries.claimId, claimId))
    .orderBy(desc(claimRecoveries.createdAt));
}

/** Sum of approved recoveries for a claim (NGN). */
export async function sumApprovedRecoveries(
  db: RecoveryDb,
  claimId: number
): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`COALESCE(SUM(${claimRecoveries.amount}), 0)` })
    .from(claimRecoveries)
    .where(
      and(
        eq(claimRecoveries.claimId, claimId),
        eq(claimRecoveries.status, "approved")
      )
    );
  return Number(row?.total ?? 0);
}
