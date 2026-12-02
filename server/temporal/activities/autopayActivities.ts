import { getDb } from "../../db";
import { runAutopaySweep, runAutopayRetryPass } from "../../lib/autopayEngine";
import logger from "../../_core/logger";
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
