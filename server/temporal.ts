// TypeScript enabled — Sprint 96 security audit
/**
 * InsurePortal Temporal Client
 * Provides a Temporal client for scheduling and triggering workflows.
 *
 * Workflows:
 *   SettlementWorkflow — daily settlement at 17:00 WAT
 *     Activities: aggregateSettlement → notifyAgents → archiveSettlement
 *
 * Usage:
 *   import { triggerSettlement, getTemporalClient } from "./temporal";
 *   await triggerSettlement({ date: "2025-01-15" });
 */
// Type-only import: erased at compile time. The runtime import is lazy
// (inside getTemporalClient) because @temporalio/client's module graph can
// fail to load where the Temporal/protobufjs dependency chain is unavailable
// or incompatible — that must not take down every router importing this
// module at import time. Callers already degrade gracefully on null.
import type { Client } from "@temporalio/client";

import logger from "./_core/logger";

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
const TEMPORAL_NAMESPACE = process.env.TEMPORAL_NAMESPACE ?? "default";
const SETTLEMENT_TASK_QUEUE = "settlement-queue";

let _client: Client | null = null;
// Captured when the SDK import succeeds so instanceof checks keep working.
let WorkflowExecutionAlreadyStartedErrorRef:
  | (new (...args: any[]) => Error)
  | null = null;

/**
 * Get (or create) the shared Temporal client.
 * Returns null if Temporal is unavailable — callers must handle gracefully.
 */
export async function getTemporalClient(): Promise<Client | null> {
  if (_client) return _client;

  try {
    const { Connection, Client, WorkflowExecutionAlreadyStartedError } =
      await import("@temporalio/client");
    WorkflowExecutionAlreadyStartedErrorRef =
      WorkflowExecutionAlreadyStartedError;
    const connection = await Connection.connect({
      address: TEMPORAL_ADDRESS,
    });
    _client = new Client({
      connection,
      namespace: TEMPORAL_NAMESPACE,
    });
    logger.info(
      `[Temporal] Connected to ${TEMPORAL_ADDRESS} (namespace: ${TEMPORAL_NAMESPACE})`
    );
    return _client;
  } catch (err) {
    logger.warn(
      { err },
      "[Temporal] Connection failed — workflow scheduling unavailable"
    );
    return null;
  }
}

export interface SettlementInput {
  date: string; // ISO date string e.g. "2025-01-15"
  triggeredBy?: string; // "cron" | "manual" | agentId
}

export interface SettlementResult {
  agentsProcessed: number;
  totalVolume: number;
  totalCommission: number;
  smsCount: number;
  errors: string[];
  completedAt: string;
}

/**
 * Trigger the SettlementWorkflow for a given date.
 * Uses workflowId = `settlement-{date}` to prevent duplicate runs.
 */
export async function triggerSettlement(
  input: SettlementInput
): Promise<string | null> {
  const client = await getTemporalClient();
  if (!client) {
    logger.warn("[Temporal] Cannot trigger settlement — Temporal unavailable");
    return null;
  }

  const workflowId = `settlement-${input.date}`;

  try {
    const handle = await client.workflow.start("SettlementWorkflow", {
      taskQueue: SETTLEMENT_TASK_QUEUE,
      workflowId,
      args: [input],
    });
    logger.info(
      `[Temporal] Settlement workflow started: ${workflowId} (runId: ${handle.firstExecutionRunId})`
    );
    return handle.firstExecutionRunId;
  } catch (err) {
    if (
      WorkflowExecutionAlreadyStartedErrorRef &&
      err instanceof WorkflowExecutionAlreadyStartedErrorRef
    ) {
      logger.warn(`[Temporal] Settlement for ${input.date} already running`);
      return null;
    }
    logger.error({ err }, "[Temporal] Failed to start settlement workflow");
    return null;
  }
}

/**
 * Schedule a daily settlement cron via Temporal.
 * This replaces the node-cron schedule when Temporal is available.
 * Cron: "0 16 * * *" = 16:00 UTC = 17:00 WAT (Africa/Lagos, UTC+1, no DST).
 * Settlement dates passed to workflows are Africa/Lagos business dates
 * (server/lib/lagosDate.ts) — OPS-7.
 */
export async function scheduleSettlementCron(): Promise<void> {
  const client = await getTemporalClient();
  if (!client) {
    logger.info(
      "[Temporal] Skipping cron schedule — Temporal unavailable (node-cron will be used)"
    );
    return;
  }

  const scheduleId = "daily-settlement-cron";

  try {
    await client.schedule.create({
      scheduleId,
      spec: {
        cronExpressions: ["0 16 * * *"], // 16:00 UTC = 17:00 WAT
      },
      action: {
        type: "startWorkflow",
        workflowType: "SettlementWorkflow",
        taskQueue: SETTLEMENT_TASK_QUEUE,
        args: [{ triggeredBy: "cron" }],
      },
    });
    logger.info(
      `[Temporal] Daily settlement cron scheduled (scheduleId: ${scheduleId})`
    );
  } catch (err: unknown) {
    // Schedule already exists — that's fine
    if (err instanceof Error && err.message?.includes("already exists")) {
      logger.debug("[Temporal] Settlement cron schedule already exists");
    } else {
      logger.warn(
        { err },
        "[Temporal] Failed to create settlement cron schedule"
      );
    }
  }
}

/**
 * Get the status of a settlement workflow by date.
 */
export async function getSettlementStatus(date: string): Promise<{
  status: string;
  result?: SettlementResult;
} | null> {
  const client = await getTemporalClient();
  if (!client) return null;

  const workflowId = `settlement-${date}`;
  try {
    const handle = client.workflow.getHandle(workflowId);
    const desc = await handle.describe();
    return { status: desc.status.name };
  } catch {
    return null;
  }
}

/**
 * Q-wave Q1 (2026-09-25): start the freemium-upgrade reminder journey for a
 * new freemium enrollment. Uses the same client pattern as triggerSettlement;
 * returns null (graceful) when Temporal is unavailable — enrollment itself is
 * committed to PostgreSQL first, so the reminder is best-effort notification,
// never a funds/authz path.
 */
export async function startFreemiumUpgradeReminder(input: {
  enrollmentId: number;
  customerId: number;
  reminderDelayDays?: number;
}): Promise<string | null> {
  const client = await getTemporalClient();
  if (!client) {
    logger.warn(
      "[Temporal] Cannot start freemium-upgrade reminder — Temporal unavailable"
    );
    return null;
  }
  const workflowId = `freemium-upgrade-reminder-${input.enrollmentId}`;
  try {
    const handle = await client.workflow.start(
      "FreemiumUpgradeReminderWorkflow",
      {
        taskQueue: SETTLEMENT_TASK_QUEUE,
        workflowId,
        args: [
          {
            enrollmentId: input.enrollmentId,
            customerId: input.customerId,
            reminderDelayDays: input.reminderDelayDays ?? 14,
          },
        ],
      }
    );
    logger.info(
      `[Temporal] Freemium upgrade reminder started: ${workflowId} (runId: ${handle.firstExecutionRunId})`
    );
    return handle.firstExecutionRunId;
  } catch (err) {
    if (
      WorkflowExecutionAlreadyStartedErrorRef &&
      err instanceof WorkflowExecutionAlreadyStartedErrorRef
    ) {
      return null; // already scheduled — idempotent
    }
    logger.error(
      { err },
      "[Temporal] Failed to start freemium-upgrade reminder workflow"
    );
    return null;
  }
}

const AUTOPAY_TASK_QUEUE = "autopay-queue";
export interface AutopayScheduleInput {
  mandateId: number; policyId: number; customerId: number;
  paystackAuthorizationCode: string; email: string;
}
export async function signalAutopayMandateCreated(input: AutopayScheduleInput): Promise<string | null> {
  const client = await getTemporalClient();
  if (!client) { logger.warn("[Temporal] Cannot signal autopay mandate — Temporal unavailable"); return null; }
  const workflowId = `autopay-mandate-${input.mandateId}`;
  try {
    const handle = await client.workflow.start("PremiumCollectionWorkflow", { taskQueue: AUTOPAY_TASK_QUEUE, workflowId, args: [input] });
    logger.info(`[Temporal] PremiumCollectionWorkflow started: ${workflowId}`);
    return workflowId;
  } catch (err) {
    if (WorkflowExecutionAlreadyStartedErrorRef && err instanceof WorkflowExecutionAlreadyStartedErrorRef) { return workflowId; }
    logger.error({ err }, "[Temporal] Failed to start PremiumCollectionWorkflow"); return null;
  }
}
export async function startAutopayCollectionWorkflow(): Promise<string | null> {
  const client = await getTemporalClient();
  if (!client) { logger.warn("[Temporal] Cannot start autopay collection — Temporal unavailable"); return null; }
  const workflowId = `autopay-collection-${Date.now()}`;
  try {
    const handle = await client.workflow.start("PremiumCollectionWorkflow", { taskQueue: AUTOPAY_TASK_QUEUE, workflowId, args: [{ sweepType: "daily", triggeredAt: new Date().toISOString() }] });
    logger.info(`[Temporal] Autopay collection workflow started: ${workflowId}`);
    return workflowId;
  } catch (err) {
    logger.error({ err }, "[Temporal] Failed to start autopay collection workflow"); return null;
  }
}
export async function cancelAutopaySchedule(mandateId: number): Promise<void> {
  const client = await getTemporalClient();
  if (!client) return;
  try { await client.workflow.getHandle(`autopay-mandate-${mandateId}`).cancel(); }
  catch (err) { logger.warn({ err }, "[Temporal] Failed to cancel autopay workflow"); }
}
const LAKEHOUSE_TASK_QUEUE = "lakehouse-queue";

export async function triggerLakehouseWorkflow(
  input: { triggeredBy: "cron" | "manual" | "backfill"; backfillDate?: string }
): Promise<string | null> {
  const client = await getTemporalClient();
  if (!client) {
    logger.warn("[Temporal] Cannot trigger lakehouse workflow — Temporal unavailable");
    return null;
  }
  const workflowId = `lakehouse-${input.triggeredBy}-${Date.now()}`;
  try {
    const handle = await client.workflow.start("LakehouseMedallionWorkflow", {
      taskQueue: LAKEHOUSE_TASK_QUEUE,
      workflowId,
      args: [input],
    });
    logger.info(`[Temporal] Lakehouse workflow started: ${workflowId}`);
    return handle.firstExecutionRunId;
  } catch (err) {
    if (
      WorkflowExecutionAlreadyStartedErrorRef &&
      err instanceof WorkflowExecutionAlreadyStartedErrorRef
    ) {
      logger.warn(`[Temporal] Lakehouse workflow already running`);
      return null;
    }
    logger.error({ err }, "[Temporal] Failed to start lakehouse workflow");
    return null;
  }
}

export async function scheduleLakehouseCron(): Promise<void> {
  const client = await getTemporalClient();
  if (!client) {
    logger.info("[Temporal] Skipping lakehouse cron schedule — Temporal unavailable");
    return;
  }
  const scheduleId = "lakehouse-daily-cron";
  try {
    await client.schedule.create({
      scheduleId,
      spec: {
        cronExpressions: ["0 2 * * *"], // 02:00 UTC daily
      },
      action: {
        type: "startWorkflow",
        workflowType: "LakehouseMedallionWorkflow",
        taskQueue: LAKEHOUSE_TASK_QUEUE,
        args: [{ triggeredBy: "cron" }],
      },
    });
    logger.info(`[Temporal] Lakehouse daily cron scheduled (scheduleId: ${scheduleId})`);
  } catch (err: unknown) {
    if (err instanceof Error && err.message?.includes("already exists")) {
      logger.debug("[Temporal] Lakehouse cron schedule already exists");
    } else {
      logger.warn({ err }, "[Temporal] Failed to create lakehouse cron schedule");
    }
  }
}

export default {
  getTemporalClient, triggerSettlement, scheduleSettlementCron, getSettlementStatus,
  startFreemiumUpgradeReminder, signalAutopayMandateCreated, startAutopayCollectionWorkflow, cancelAutopaySchedule,
  triggerLakehouseWorkflow, scheduleLakehouseCron,
};
