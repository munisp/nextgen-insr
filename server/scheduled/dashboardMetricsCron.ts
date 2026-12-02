/**
 * dashboardMetricsCron.ts — §07 Dashboard Metrics Refresh Job (2026-12-02 W14)
 *
 * Refreshes the dashboard_metrics snapshot table weekly.
 * Publication rule: two-runs-behind (week ending 7 days ago).
 *
 * Scheduling: if Temporal client is available, schedule as a workflow;
 * otherwise fall back to a node-cron pattern (caller responsible for
 * cron wiring). This file provides the core refresh logic.
 */
import { getDb } from "../db";
import { getLatestPublishableWeekEnding, materializeDashboardMetrics } from "../lib/dashboardMetrics";
// 2026-12-02 (W14 CI ratchet fix): named import — default-importing the
// `logger` name trips import/no-named-as-default (+1 over baseline 41).
import { logger } from "../_core/logger";

export async function refreshDashboardMetrics(): Promise<{ weekEnding: string; status: "success" | "error"; error?: string }> {
  const db = await getDb();
  if (!db) {
    logger.warn("[DashboardMetricsCron] DB unavailable; skipping refresh");
    return { weekEnding: "", status: "error", error: "Database unavailable" };
  }
  const weekEnding = getLatestPublishableWeekEnding();
  const weekStr = weekEnding.toISOString().slice(0, 10);
  try {
    await materializeDashboardMetrics(db, weekEnding);
    logger.info(`[DashboardMetricsCron] Refreshed snapshot for week ending ${weekStr}`);
    return { weekEnding: weekStr, status: "success" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err }, `[DashboardMetricsCron] Failed to refresh ${weekStr}: ${msg}`);
    return { weekEnding: weekStr, status: "error", error: msg };
  }
}

/**
 * Entry point for cron trigger (e.g., node-cron or Temporal activity).
 * 2026-12-02 W14: if using node-cron, wire this function to a weekly
 * cron expression such as "0 3 * * 1" (Monday 03:00 UTC).
 */
export async function handleDashboardMetricsCron(): Promise<void> {
  const result = await refreshDashboardMetrics();
  if (result.status === "error") {
    logger.warn(`[DashboardMetricsCron] Run failed: ${result.error}`);
  }
}
