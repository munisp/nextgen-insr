/**
 * Lakehouse status read wiring — freshness per gold table, last bronze lag.
 * 2026-12-02 W17-A: adminProcedure endpoint data for lakehouse health.
 */

import { z } from "zod";
import { db } from "../db";

export const lakehouseStatusInput = z.object({
  staleHours: z.number().optional().default(24),
});

export type LakehouseStatusInput = z.infer<typeof lakehouseStatusInput>;

export interface GoldTableFreshness {
  tableName: string;
  lastRun: Date | null;
  rowCount: number;
  owner: string;
  slaHours: number;
  stale: boolean;
}

export interface BronzeLag {
  jobName: string;
  checkpoint: Date | null;
  rowCount: number;
  success: boolean;
}

export interface LakehouseStatusOutput {
  goldTables: GoldTableFreshness[];
  bronzeLag: BronzeLag[];
  checkedAt: Date;
}

export async function getLakehouseStatus(
  input: LakehouseStatusInput,
): Promise<LakehouseStatusOutput> {
  const goldRows = await db.execute(
    `SELECT table_name AS "tableName", last_run AS "lastRun", row_count AS "rowCount",
            owner, sla_hours AS "slaHours", stale
     FROM gold_freshness ORDER BY stale DESC, last_run DESC NULLS LAST`
  );
  const bronzeRows = await db.execute(
    `SELECT job_name AS "jobName", checkpoint, row_count AS "rowCount", success
     FROM lakehouse_checkpoints WHERE job_name LIKE 'bronze%' ORDER BY run_at DESC LIMIT 5`
  );
  return {
    goldTables: (goldRows.rows as unknown[]).map((r) => ({
      tableName: String((r as Record<string, unknown>).tableName),
      lastRun: (r as Record<string, unknown>).lastRun as Date | null,
      rowCount: Number((r as Record<string, unknown>).rowCount),
      owner: String((r as Record<string, unknown>).owner),
      slaHours: Number((r as Record<string, unknown>).slaHours),
      stale: Boolean((r as Record<string, unknown>).stale),
    })),
    bronzeLag: (bronzeRows.rows as unknown[]).map((r) => ({
      jobName: String((r as Record<string, unknown>).jobName),
      checkpoint: (r as Record<string, unknown>).checkpoint as Date | null,
      rowCount: Number((r as Record<string, unknown>).rowCount),
      success: Boolean((r as Record<string, unknown>).success),
    })),
    checkedAt: new Date(),
  };
}
