/**
 * glBridge.ts — 2026-11-30 (W4-A item 2): the TB→GL auto-bridge.
 *
 * TigerBeetle is the funds ledger of record; gl_entries is the GL journal
 * ledger; previously nothing connected them (bizrules-audit). Design
 * choice (documented per mission): a durable OUTBOX + retry worker, NOT
 * withTbCompensation around the journal write — reversing committed
 * customer money (premium/claim/refund) because a DERIVED-accounting
 * write failed would be the wrong failure semantics. Instead the posting
 * intent is enqueued ATOMICALLY with the business record in the same PG
 * transaction (so a rolled-back business tx can never emit a GL journal),
 * and the worker posts journals idempotently with retries.
 *
 * Guarantees:
 *  - Idempotent on tbRef (gl_posting_outbox.tb_ref UNIQUE; deterministic
 *    TB refs like RECOVERY-<id> dedupe replays by construction).
 *  - Balanced by construction: every journal is one debit row + one
 *    credit row of the SAME exact kobo amount.
 *  - Fail-closed on unmapped transfer classes: the outbox row goes
 *    'dead' with a descriptive error — there are no fallback account
 *    literals anywhere in code.
 *  - CoA mapping is DATA (gl_bridge_map, seeded by migration 0100).
 */
import { and, asc, eq, lt } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { koboToNaira } from "./moneyKobo";
import { glBridgeMap, glEntries, glPostingOutbox } from "../../drizzle/schema";
import { logger } from "../_core/logger"; // 2026-11-30 (W4-A fix1, CI ratchet): named import — the default import shadowed the named export (import/no-named-as-default)

/** Max drain attempts before a row is parked as 'dead' (loud, queryable). */
const MAX_ATTEMPTS = 10;

export interface GlPostingIntent {
  /** Deterministic TB transfer ref (e.g. RECOVERY-<id>) — the idempotency key. */
  tbRef: string;
  transferClass: string;
  amountKobo: number;
  memo?: string;
}

// db-or-transaction handle: the REAL `insert` method type from drizzle's
// NodePgDatabase (pool DBs and transaction handles share it via the common
// base class) — no hand-rolled structural type, no `any`.
type Schema = Record<string, unknown>;
type DbOrTx = Pick<NodePgDatabase<Schema>, "insert">;
type DrainDb = Pick<NodePgDatabase<Schema>, "select" | "update" | "transaction">;

/**
 * Enqueue a GL posting intent. Call INSIDE the business PG transaction so
 * the intent commits atomically with the business record. ON CONFLICT
 * (tb_ref) DO NOTHING — replay-safe.
 */
export async function enqueueGlPosting(db: DbOrTx, intent: GlPostingIntent): Promise<void> {
  await db
    .insert(glPostingOutbox)
    .values({
      tbRef: intent.tbRef,
      transferClass: intent.transferClass,
      amountKobo: intent.amountKobo,
      memo: intent.memo ?? null,
    })
    .onConflictDoNothing({ target: glPostingOutbox.tbRef });
}

/**
 * Raw-pg-client variant of enqueueGlPosting for call sites that run their
 * business transaction through withClientTransaction (e.g.
 * settleClaimPayment). Same ON CONFLICT (tb_ref) DO NOTHING idempotency.
 */
export async function enqueueGlPostingRaw(
  client: { query: (text: string, params?: unknown[]) => Promise<unknown> },
  intent: GlPostingIntent
): Promise<void> {
  await client.query(
    `INSERT INTO gl_posting_outbox (tb_ref, transfer_class, amount_kobo, memo)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tb_ref) DO NOTHING`,
    [intent.tbRef, intent.transferClass, intent.amountKobo, intent.memo ?? null]
  );
}

/**
 * Drain pending outbox rows: post each as a balanced double-entry journal
 * into gl_entries (the real schema columns) and mark it posted. Per-row
 * transactions isolate failures; retries are bounded (MAX_ATTEMPTS → dead).
 * Exported for tests; the worker below calls it on an interval.
 */
export async function drainGlOutbox(db: DrainDb, limit = 50): Promise<{ posted: number; dead: number; retried: number }> {
  const pending = await db
    .select()
    .from(glPostingOutbox)
    .where(and(eq(glPostingOutbox.status, "pending"), lt(glPostingOutbox.attempts, MAX_ATTEMPTS)))
    .orderBy(asc(glPostingOutbox.id))
    .limit(limit);

  let posted = 0, dead = 0, retried = 0;
  for (const row of pending) {
    try {
      await db.transaction(async (tx) => {
        const [map] = await tx
          .select()
          .from(glBridgeMap)
          .where(eq(glBridgeMap.transferClass, row.transferClass))
          .limit(1);
        if (!map) {
          // Fail-closed: unmapped class — park as dead with the reason.
          await tx
            .update(glPostingOutbox)
            .set({
              status: "dead",
              lastError: `unmapped transfer class '${row.transferClass}' — no gl_bridge_map row (seed gap; no fallback literals allowed)`,
            })
            .where(eq(glPostingOutbox.id, row.id));
          dead++;
          return;
        }
        const journalRef = `GLJ-${row.tbRef}`;
        const amount = koboToNaira(row.amountKobo);
        const description = `${map.description ?? row.transferClass}${row.memo ? ` — ${row.memo}` : ""} [TB ref ${row.tbRef}]`;
        await tx.insert(glEntries).values([
          {
            accountCode: map.debitAccountCode,
            accountName: map.debitAccountName,
            entryType: "debit",
            amount,
            reference: journalRef,
            description,
            periodDate: new Date(),
          },
          {
            accountCode: map.creditAccountCode,
            accountName: map.creditAccountName,
            entryType: "credit",
            amount,
            reference: journalRef,
            description,
            periodDate: new Date(),
          },
        ]);
        await tx
          .update(glPostingOutbox)
          .set({ status: "posted", journalRef, postedAt: new Date(), lastError: null })
          .where(eq(glPostingOutbox.id, row.id));
        posted++;
      });
    } catch (e) {
      retried++;
      const attempts = (row.attempts ?? 0) + 1;
      await db
        .update(glPostingOutbox)
        .set({
          attempts,
          lastError: (e as Error).message?.slice(0, 500) ?? "unknown",
          ...(attempts >= MAX_ATTEMPTS ? { status: "dead" } : {}),
        })
        .where(eq(glPostingOutbox.id, row.id));
      logger.error(`[GL-BRIDGE] drain failed for ${row.tbRef} (attempt ${attempts}): ${(e as Error).message}`);
    }
  }
  return { posted, dead, retried };
}

/**
 * Start the bridge worker (sar-retry-cron pattern): immediate catch-up run
 * on boot, then an interval drain. Wired from server/_core/index.ts.
 */
export function startGlBridgeWorker(getDb: () => Promise<DrainDb | null>, intervalMs = 60_000): void {
  const run = async () => {
    const db = await getDb();
    if (!db) return;
    const r = await drainGlOutbox(db);
    if (r.posted || r.dead || r.retried) {
      logger.info(`[GL-BRIDGE] drain: posted=${r.posted} dead=${r.dead} retried=${r.retried}`);
    }
  };
  run().catch(err => logger.error(`[GL-BRIDGE] startup drain failed: ${(err as Error).message}`));
  const t = setInterval(() => {
    run().catch(err => logger.error(`[GL-BRIDGE] scheduled drain failed: ${(err as Error).message}`));
  }, intervalMs);
  t.unref?.();
}
