/**
 * ifrs17Snapshots.ts — 2026-12-04 (W35, W31-deferred + Premiere A4): IFRS17
 * PAA measurement snapshot persistence. act_ifrs17_runs (W9-B) already
 * persists CSM invocations; this adds the PAA disclosure snapshot — LRC,
 * LIC, risk adjustment, CSM — keyed by (run_ref, period_end) with a SHA-256
 * inputs hash so any run is reproducible 12 months later (engine-spec
 * principle: 12-month reproducibility).
 *
 * Idempotent: same run_ref + period_end + identical inputs is a no-op;
 * same key with DIFFERENT inputs fails loud (a restatement must be a new
 * run_ref, never a silent overwrite of a regulatory figure).
 */
import { createHash } from "crypto";
import { sql } from "drizzle-orm";

import type { getDb } from "../db";

type SnapDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface Ifrs17SnapshotInput {
  runRef: string;
  periodEnd: string; // YYYY-MM-DD
  lrcKobo?: bigint | null;
  licKobo?: bigint | null;
  riskAdjustmentKobo?: bigint | null;
  csmKobo?: bigint | null;
  payload: Record<string, unknown>;
}

export function ifrs17InputsHash(input: Ifrs17SnapshotInput): string {
  const canonical = JSON.stringify({
    runRef: input.runRef,
    periodEnd: input.periodEnd,
    payload: input.payload,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export async function persistIfrs17Snapshot(
  db: SnapDb,
  input: Ifrs17SnapshotInput,
): Promise<{ snapshotId: number | null; replayed: boolean }> {
  const hash = ifrs17InputsHash(input);
  const existing = await db.execute(sql`
    SELECT id, inputs_hash FROM ifrs17_run_snapshots
     WHERE run_ref = ${input.runRef} AND period_end = ${input.periodEnd}
     LIMIT 1
  `);
  const prior = existing.rows[0] as Record<string, unknown> | undefined;
  if (prior) {
    if (String(prior.inputs_hash) === hash) {
      return { snapshotId: Number(prior.id), replayed: true };
    }
    throw new Error(
      `IFRS17 snapshot conflict for ${input.runRef}/${input.periodEnd}: ` +
        `inputs changed for an existing regulatory run — issue a new runRef for a restatement`,
    );
  }
  const ins = await db.execute(sql`
    INSERT INTO ifrs17_run_snapshots
      (run_ref, period_end, measurement_model, lrc_kobo, lic_kobo,
       risk_adjustment_kobo, csm_kobo, inputs_hash, payload)
    VALUES
      (${input.runRef}, ${input.periodEnd}, 'PAA',
       ${input.lrcKobo?.toString() ?? null}, ${input.licKobo?.toString() ?? null},
       ${input.riskAdjustmentKobo?.toString() ?? null}, ${input.csmKobo?.toString() ?? null},
       ${hash}, ${JSON.stringify(input.payload)})
    RETURNING id
  `);
  return { snapshotId: Number((ins.rows[0] as Record<string, unknown>).id), replayed: false };
}
