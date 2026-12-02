import { Worker } from "@temporalio/worker";
import { PremiumCollectionWorkflow } from "./workflows/premiumCollection";
import * as activities from "./activities/autopayActivities";
// 2026-12-02 W13-leg: named import (import/no-named-as-default ratchet).
import { logger } from "../_core/logger";
const AUTOPAY_TASK_QUEUE = "autopay-queue";
export async function startAutopayWorker(): Promise<void> {
  try {
    const worker = await Worker.create({
      workflowsPath: require.resolve("./workflows/premiumCollection"),
      activities, taskQueue: AUTOPAY_TASK_QUEUE, maxConcurrentActivityTaskExecutions: 10,
    });
    logger.info(`[TemporalWorker] Autopay worker started on ${AUTOPAY_TASK_QUEUE}`);
    worker.run();
  } catch (err) {
    logger.error({ err }, "[TemporalWorker] FAILED to start autopay worker");
    import("../lib/analyticsMetrics").then(({ recordMetric }) => recordMetric("temporal.worker.start.failed", 1).catch(() => {})).catch(() => {});
  }
}
