/**
 * claimSlaPenalty.ts — 2026-12-04 (W35, Trust Dividend commitment 02 /
 * Premiere C4): SLA penalty auto-credit.
 *
 * The published promise has a price attached: ₦5,000 to the customer for
 * every WORKING DAY a settlement-window breach stays open, credited
 * automatically — the customer never asks. A promise without a price is
 * advertising; this module makes the penalty a ledger fact.
 *
 * Mechanics:
 *   - accrueSlaPenalty(db, claimId, breachId, settlementDeadlineAt, now)
 *     recomputes working days late (Mon–Fri) and upserts the penalty row
 *     monotonically (amount never decreases). Idempotent per claim via the
 *     claim_sla_penalties.claim_id unique index.
 *   - creditSlaPenalties(db) pays accrued penalties through the SAME
 *     TigerBeetle double-entry + claims-payments-adjacent ledger discipline
 *     as settlements: a TB transfer (penalty account) is posted first; the
 *     row flips to 'credited' with payout ref + transfer id. TB failure is
 *     LOUD (row stays 'accrued', error logged) — never silently skipped.
 *
 * Outbox event `claim.sla_penalty_credited` is emitted per credit so the
 * WhatsApp notifier can tell the customer the penalty landed.
 */
import { sql } from "drizzle-orm";

import { logger } from "../_core/logger";
import type { getDb } from "../db";

type PenDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Published penalty: ₦5,000 per working day late (in kobo). */
export const SLA_PENALTY_PER_WORKING_DAY_KOBO = 500_000n;

/** TigerBeetle accounts for the penalty leg (chart-of-accounts constants). */
const TB_PENALTY_EXPENSE_ACCOUNT = "5100"; // claims SLA penalty expense
const TB_CLAIMS_PAYABLE_ACCOUNT = "2100";  // claims payable

/** Count Mon–Fri working days strictly AFTER `deadline` up to `now`. */
export function workingDaysLate(deadline: Date, now: Date): number {
  if (now <= deadline) return 0;
  const d = new Date(Date.UTC(deadline.getUTCFullYear(), deadline.getUTCMonth(), deadline.getUTCDate()));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let days = 0;
  while (d < end) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) days++;
  }
  return days;
}

/**
 * Accrue (or grow) the penalty for a settlement breach. Returns the accrued
 * amount in kobo; 0 when nothing is due yet. Monotonic: a replayed sweep
 * with the same `now` is a no-op; a later sweep only increases the amount.
 */
export async function accrueSlaPenalty(
  db: PenDb,
  claimId: number,
  breachId: number,
  settlementDeadlineAt: Date,
  now: Date = new Date(),
): Promise<bigint> {
  const days = workingDaysLate(settlementDeadlineAt, now);
  if (days <= 0) return 0n;
  const amount = SLA_PENALTY_PER_WORKING_DAY_KOBO * BigInt(days);
  await db.execute(sql`
    INSERT INTO claim_sla_penalties
      (claim_id, breach_id, working_days_late, amount_kobo, status, metadata, created_at, updated_at)
    VALUES
      (${claimId}, ${breachId}, ${days}, ${amount.toString()}, 'accrued',
       ${JSON.stringify({ perDayKobo: SLA_PENALTY_PER_WORKING_DAY_KOBO.toString(), deadlineAt: settlementDeadlineAt.toISOString() })},
       ${now}, ${now})
    ON CONFLICT (claim_id) DO UPDATE
      SET working_days_late = GREATEST(claim_sla_penalties.working_days_late, EXCLUDED.working_days_late),
          amount_kobo = GREATEST(claim_sla_penalties.amount_kobo, EXCLUDED.amount_kobo),
          updated_at = EXCLUDED.updated_at
      WHERE claim_sla_penalties.status = 'accrued'
  `);
  return amount;
}

export interface PenaltyCreditResult {
  attempted: number;
  credited: number;
  failed: number;
}

/**
 * Credit every accrued penalty. Uses the repo's TB client lazily so the
 * accrual path never depends on ledger availability (degrade = stay accrued,
 * log loud); the credit path itself is fail-loud per row.
 */
export async function creditSlaPenalties(
  db: PenDb,
  opts: { now?: Date; limit?: number } = {},
): Promise<PenaltyCreditResult> {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
  const rows = await db.execute(sql`
    SELECT p.id, p.claim_id, p.amount_kobo, c."policyId"
      FROM claim_sla_penalties p
      JOIN claims c ON c.id = p.claim_id
     WHERE p.status = 'accrued'
     ORDER BY p.id
     LIMIT ${limit}
  `);
  const result: PenaltyCreditResult = { attempted: 0, credited: 0, failed: 0 };

  for (const row of rows.rows as Record<string, unknown>[]) {
    result.attempted++;
    const penaltyId = Number(row.id);
    const claimId = Number(row.claim_id);
    const amountKobo = BigInt(String(row.amount_kobo));
    const payoutRef = `SLAPEN-${claimId}`;
    try {
      const { tbCreateTransfer } = await import("../tbClient");
      // 2026-12-04 (W35): deterministic id + durable ref registry make a
      // retried credit idempotent instead of a double-pay (same PAY pattern
      // as claimSettlement).
      const tb = await tbCreateTransfer({
        id: `sla-penalty-${claimId}`,
        debitAccountId: TB_PENALTY_EXPENSE_ACCOUNT,
        creditAccountId: TB_CLAIMS_PAYABLE_ACCOUNT,
        amount: Number(amountKobo), // TBTransferRequest.amount is kobo number
        ledger: 1,
        code: 7201, // SLA penalty transfer code (chart-of-accounts)
        ref: payoutRef,
        txType: "claim_sla_penalty",
      });
      const upd = await db.execute(sql`
        UPDATE claim_sla_penalties
           SET status = 'credited', payout_ref = ${payoutRef},
               tb_transfer_id = ${String((tb as { id?: unknown } | null)?.id ?? `sla-penalty-${claimId}`)},
               credited_at = ${now}, updated_at = ${now}
         WHERE id = ${penaltyId} AND status = 'accrued'
      `);
      if ((upd.rowCount ?? 0) === 1) {
        result.credited++;
        await db.execute(sql`
          INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
          VALUES ('claim', ${String(claimId)}, 'claim.sla_penalty_credited', 'claim.sla_penalty_credited',
                  ${JSON.stringify({ claimId, amountKobo: amountKobo.toString(), payoutRef })}, 'pending', ${now})
        `).catch((e: Error) => logger.warn({ err: e.message, claimId }, "[SlaPenalty] outbox emit failed (credit durable)"));
      }
    } catch (err) {
      result.failed++;
      logger.error({ err: (err as Error).message, claimId, penaltyId }, "[SlaPenalty] credit failed — stays accrued, retry next sweep");
    }
  }
  return result;
}
