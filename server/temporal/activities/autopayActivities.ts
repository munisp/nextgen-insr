import { getDb } from "../../db";
import { runAutopaySweep, runAutopayRetryPass } from "../../lib/autopayEngine";
// 2026-12-02 W13-leg: named import (import/no-named-as-default ratchet).
import { logger } from "../../_core/logger";
export async function runAutopaySweepActivity(): Promise<{ examined: number; charged: number; failed: number; preNotified: number; errors: number; }> {
  const db = await getDb();
  if (!db) { logger.error("[AutopayActivity] DB unavailable"); throw new Error("DB unavailable"); }
  return runAutopaySweep(db, { now: new Date() });
}
export async function runAutopayRetryPassActivity(): Promise<{ retried: number; charged: number; failed: number; exhausted: number; errors: number; }> {
  const db = await getDb();
  if (!db) { logger.error("[AutopayActivity] DB unavailable"); throw new Error("DB unavailable"); }
  return runAutopayRetryPass(db, { now: new Date() });
}
