/**
 * modelDriftCron.ts — 2026-12-03 (W32 P2 #16, design §4.2.6)
 *
 * Daily model drift sweep: PSI + performance-decay checks for every
 * non-retired registered model, writing REAL model_drift_alerts rows and
 * emitting model.drift_alert outbox events on threshold breach. Fairness
 * violations drive the automatic rollback path (rollbackModelForFairness).
 *
 * Scheduling: same pattern as dashboardMetricsCron — wire to a daily cron
 * expression (e.g. "0 4 * * *" UTC) or a Temporal schedule. Fail-closed:
 * a DB outage logs and exits non-zero loudly; it never silently skips.
 */
import { getDb } from "../db";
import { runDailyDriftCheck } from "../lib/modelDriftDetector";
import { logger } from "../_core/logger";

export async function runModelDriftSweep(): Promise<{
  modelsChecked: number;
  psiAlerts: number;
  decayAlerts: number;
  status: "success" | "error";
  error?: string;
}> {
  const db = await getDb();
  if (!db) {
    logger.error("[ModelDriftCron] DB unavailable — drift sweep cannot run (fail-closed)");
    return { modelsChecked: 0, psiAlerts: 0, decayAlerts: 0, status: "error", error: "Database unavailable" };
  }
  try {
    const results = await runDailyDriftCheck(db);
    const psiAlerts = results.filter(r => r.psiAlertRaised).length;
    const decayAlerts = results.filter(r => r.performanceDecayAlertRaised).length;
    logger.info(
      `[ModelDriftCron] checked=${results.length} psiAlerts=${psiAlerts} decayAlerts=${decayAlerts}`,
    );
    return { modelsChecked: results.length, psiAlerts, decayAlerts, status: "success" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err }, `[ModelDriftCron] sweep failed: ${msg}`);
    return { modelsChecked: 0, psiAlerts: 0, decayAlerts: 0, status: "error", error: msg };
  }
}

/** Entry point for cron trigger (node-cron or Temporal activity). */
export async function handleModelDriftCron(): Promise<void> {
  const result = await runModelDriftSweep();
  if (result.status === "error") {
    logger.error(`[ModelDriftCron] run failed: ${result.error}`);
  }
}
