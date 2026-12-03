/**
 * stalePendingSweeper.ts — 2026-12-04 (W33, stale-pending sweeper ticket).
 *
 * Finds ledger transfers and claim settlements that are stuck in a pending
 * state beyond their thresholds and makes them LOUDLY visible instead of
 * silently aging:
 *
 *   1. tb_transfer_registry rows still 'indeterminate' after
 *      STALE_PENDING_TB_MINUTES (default 30) — commit state UNKNOWN. They are
 *      transitioned to 'stuck' (terminal-for-retry: the client will no
 *      longer auto-repost them) and an outbox alert is emitted per ref.
 *      Reconciliation/ops must resolve them manually against the upstream
 *      ledger.
 *   2. claims_payments rows 'processed' with no tbTransferId older than the
 *      same threshold — PG leg committed, ledger leg missing (compensation
 *      may have failed). Alerted, never auto-mutated (money path).
 *
 * Fail-closed: a DB outage throws (the cron runner logs+retries); the
 * sweeper never swallows a scan failure silently.
 */
import { and, eq, lt, sql } from "drizzle-orm";

import { getDb } from "../db";
import { logger } from "../_core/logger";
import { enqueueOutboxEventBestEffort } from "../lib/outboxEmit";

export const STALE_PENDING_TB_MINUTES = Number(
  process.env.STALE_PENDING_TB_MINUTES ?? 30
);

export interface StalePendingSweepResult {
  tbStuck: number;
  orphanPayments: number;
  scannedAt: string;
}

export async function runStalePendingSweep(): Promise<StalePendingSweepResult> {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable"); // fail-closed
  const { tbTransferRegistry } = await import("../../drizzle/schema");

  const cutoff = new Date(Date.now() - STALE_PENDING_TB_MINUTES * 60_000);

  // 1) indeterminate → stuck (terminal-for-retry) + one alert per ref
  const stale = await db
    .select({ ref: tbTransferRegistry.ref, transferId: tbTransferRegistry.transferId })
    .from(tbTransferRegistry)
    .where(
      and(
        eq(tbTransferRegistry.status, "indeterminate"),
        lt(tbTransferRegistry.updatedAt, cutoff)
      )
    )
    .limit(500);

  let tbStuck = 0;
  for (const row of stale) {
    await db
      .update(tbTransferRegistry)
      .set({ status: "stuck", updatedAt: new Date() })
      .where(
        and(
          eq(tbTransferRegistry.ref, row.ref),
          eq(tbTransferRegistry.status, "indeterminate") // expected-state guard
        )
      );
    await enqueueOutboxEventBestEffort(db, {
      topic: "ledger.transfer_stuck",
      eventType: "ledger.transfer_stuck",
      aggregateId: row.ref,
      aggregateType: "tb_transfer",
      payload: {
        ref: row.ref,
        transferId: row.transferId ?? null,
        staleMinutes: STALE_PENDING_TB_MINUTES,
        note: "Commit state UNKNOWN — reconcile against upstream ledger before any manual retry.",
      },
    });
    logger.error(
      `[stalePendingSweeper] STUCK transfer ref=${row.ref} transferId=${row.transferId ?? "n/a"} — indeterminate > ${STALE_PENDING_TB_MINUTES}m; manual reconciliation required`
    );
    tbStuck += 1;
  }

  // 2) orphan payments (PG processed, no ledger id) — alert only, never mutate
  const orphans = await db.execute(sql`
    SELECT id, "claimId", "paymentRef"
      FROM claims_payments
     WHERE status = 'processed'
       AND "tbTransferId" IS NULL
       AND "processedAt" < ${cutoff}
     LIMIT 500
  `);
  const orphanRows = (orphans as unknown as { rows?: Array<{ id: number; claimId: number; paymentRef: string }> }).rows ?? [];
  for (const row of orphanRows) {
    await enqueueOutboxEventBestEffort(db, {
      topic: "ledger.orphan_payment_detected",
      eventType: "ledger.orphan_payment_detected",
      aggregateId: String(row.id),
      aggregateType: "claims_payment",
      payload: {
        paymentId: row.id,
        claimId: row.claimId,
        paymentRef: row.paymentRef,
        note: "PG payment processed with no TigerBeetle transfer id — verify compensating reversal posted.",
      },
    });
    logger.error(
      `[stalePendingSweeper] ORPHAN payment id=${row.id} claimId=${row.claimId} ref=${row.paymentRef} — no ledger leg; reconciliation required`
    );
  }

  const result: StalePendingSweepResult = {
    tbStuck,
    orphanPayments: orphanRows.length,
    scannedAt: new Date().toISOString(),
  };
  if (tbStuck > 0 || orphanRows.length > 0) {
    logger.error(`[stalePendingSweeper] sweep complete: ${JSON.stringify(result)}`);
  } else {
    logger.info(`[stalePendingSweeper] sweep clean: ${JSON.stringify(result)}`);
  }
  return result;
}

/** Cron entrypoint (same shape as modelDriftCron). */
export async function handleStalePendingCron(): Promise<StalePendingSweepResult> {
  return runStalePendingSweep();
}
