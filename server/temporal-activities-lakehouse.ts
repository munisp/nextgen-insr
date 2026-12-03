/**
 * Temporal Activities — Lakehouse Medallion Pipeline (W31)
 * 2026-12-06 W31: Wraps lakehouse runner.py jobs with durable execution,
 * retry policies, and Prometheus metrics emission.
 *
 * All activities run in the worker process with full access to DB,
 * subprocess execution, and external APIs.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { logger } from "./_core/logger";
import { getDb } from "./db";
import { lakehouseDlq } from "../drizzle/schema";

const execFileAsync = promisify(execFile);

const LAKEHOUSE_RUNNER = process.env.LAKEHOUSE_RUNNER_PATH ??
  "services/lakehouse/lakehouse/runner.py";
const PYTHON_BIN = process.env.LAKEHOUSE_PYTHON_BIN ?? "python3";

// ── Metrics emission helper ──────────────────────────────────────────────────
interface LakehouseMetrics {
  job: string;
  durationMs: number;
  rows: number;
  success: boolean;
  error?: string;
}

async function emitLakehouseMetrics(metrics: LakehouseMetrics): Promise<void> {
  // Prometheus pushgateway or stdout for log-based metrics collection
  logger.info(
    `[LakehouseMetrics] job=${metrics.job} duration_ms=${metrics.durationMs} ` +
    `rows=${metrics.rows} success=${metrics.success}` +
    (metrics.error ? ` error="${metrics.error}"` : "")
  );
}

// ── Lakehouse Runner Activities ──────────────────────────────────────────────

export async function runBronzeJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "bronze",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    logger.info("[Lakehouse] Bronze job completed:\n%s", stdout);
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "bronze", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("[Lakehouse] Bronze job failed: %s", msg);
    await emitLakehouseMetrics({ job: "bronze", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`bronze_job_failed: ${msg}`);
  }
}

export async function runSilverPolicyJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "silver-policy",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "silver-policy", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "silver-policy", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`silver_policy_job_failed: ${msg}`);
  }
}

export async function runSilverClaimJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "silver-claim",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "silver-claim", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "silver-claim", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`silver_claim_job_failed: ${msg}`);
  }
}

export async function runSilverPaymentJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "silver-payment",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "silver-payment", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "silver-payment", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`silver_payment_job_failed: ${msg}`);
  }
}

export async function runGoldLossRatioJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "gold-loss-ratio",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "gold-loss-ratio", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "gold-loss-ratio", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`gold_loss_ratio_job_failed: ${msg}`);
  }
}

export async function runGoldClaimsKpiJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "gold-claims-kpi",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "gold-claims-kpi", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "gold-claims-kpi", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`gold_claims_kpi_job_failed: ${msg}`);
  }
}

export async function runGoldDashboardJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "gold-dashboard",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "gold-dashboard", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "gold-dashboard", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`gold_dashboard_job_failed: ${msg}`);
  }
}

export async function runSyncDashboardJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "sync-dashboard",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "sync-dashboard", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "sync-dashboard", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`sync_dashboard_job_failed: ${msg}`);
  }
}

export async function runFreshnessJob(): Promise<{ rows: number; durationMs: number }> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [
      "-m", "lakehouse.runner",
      "--job", "freshness",
    ], { cwd: "services/lakehouse", timeout: 300_000 });
    const rows = _parseRowsFromOutput(stdout);
    const durationMs = Date.now() - start;
    await emitLakehouseMetrics({ job: "freshness", durationMs, rows, success: true });
    return { rows, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    await emitLakehouseMetrics({ job: "freshness", durationMs, rows: 0, success: false, error: msg });
    throw new Error(`freshness_job_failed: ${msg}`);
  }
}

// ── DLQ handling ─────────────────────────────────────────────────────────────

export async function sendToLakehouseDLQ(input: {
  job: string;
  error: string;
  payload: unknown;
}): Promise<{ sent: boolean }> {
  // 2026-12-03 (W31): REAL dead-letter write — inserts into lakehouse_dlq
  // (drizzle/0124_w31_lakehouse.sql). Fails LOUD (throws) so Temporal's
  // activity retry sees the failure; a DLQ that cannot persist must never
  // report success. The mockware "in production this writes..." comment
  // shipped in the original W31 push was removed by the orchestrator.
  logger.error(
    { job: input.job, error: input.error, payload: input.payload },
    "[LakehouseDLQ] routing failed job to lakehouse_dlq"
  );
  const db = await getDb();
  if (!db) {
    throw new Error("lakehouse_dlq write failed: database unavailable");
  }
  await db.insert(lakehouseDlq).values({
    jobName: input.job,
    payload: (input.payload ?? {}) as Record<string, unknown>,
    errorMsg: input.error,
  });
  return { sent: true };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function _parseRowsFromOutput(stdout: string): number {
  // Parse "Job X completed in Y ms, Z rows" from runner.py output
  const match = stdout.match(/(\d+)\s+rows?/);
  return match ? parseInt(match[1], 10) : 0;
}
