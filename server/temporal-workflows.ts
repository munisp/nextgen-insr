// @ts-check
/**
 * InsurePortal POS — Temporal Workflow Definitions
 * These run inside the Temporal sandbox (no direct I/O).
 * All I/O is delegated to activities.
 */
import {
  proxyActivities,
  defineSignal,
  defineQuery,
  setHandler,
  condition,
  sleep,
  log,
  workflowInfo,
} from "@temporalio/workflow";

import * as journeyActivities from "./journey-activities";
import type * as activities from "./temporal-activities";
import type * as lakehouseActivities from "./temporal-activities-lakehouse";

// ── Activity proxies ──────────────────────────────────────────────────────────
const {
  fetchUnsettledTransactions,
  groupTransactionsByAgent,
  calculateAgentSettlements,
  validateSettlementAmounts,
  executeSettlementTransfers,
  markTransactionsAsSettled,
  generateSettlementReport,
  notifyAgentsOfSettlement,
  archiveSettlementBatch,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "5 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1s",
    backoffCoefficient: 2,
    maximumInterval: "30s",
  },
});

// ── Signals & Queries ─────────────────────────────────────────────────────────
export const pauseSettlementSignal =
  defineSignal<[{ reason: string }]>("pauseSettlement");
export const resumeSettlementSignal = defineSignal("resumeSettlement");
export const cancelSettlementSignal =
  defineSignal<[{ reason: string }]>("cancelSettlement");
export const getSettlementStatusQuery = defineQuery<SettlementStatus>(
  "getSettlementStatus"
);

export interface SettlementStatus {
  phase: string;
  agentsProcessed: number;
  totalAgents: number;
  totalAmountSettled: number;
  paused: boolean;
  cancelled: boolean;
  errors: string[];
}

// ── Settlement Workflow ───────────────────────────────────────────────────────
export interface SettlementWorkflowInput {
  settlementDate: string; // ISO date string e.g. "2026-04-09"
  batchId: string;
  currency: string;
  dryRun?: boolean;
}

export async function SettlementWorkflow(
  input: SettlementWorkflowInput
): Promise<{ success: boolean; batchId: string; report: string }> {
  const { workflowId } = workflowInfo();
  let paused = false;
  let cancelled = false;
  let cancelReason = "";
  const status: SettlementStatus = {
    phase: "initializing",
    agentsProcessed: 0,
    totalAgents: 0,
    totalAmountSettled: 0,
    paused: false,
    cancelled: false,
    errors: [],
  };

  // Register signal handlers
  setHandler(pauseSettlementSignal, ({ reason }) => {
    log.info("Settlement paused", { reason, workflowId });
    paused = true;
    status.paused = true;
    status.phase = "paused";
  });

  setHandler(resumeSettlementSignal, () => {
    log.info("Settlement resumed", { workflowId });
    paused = false;
    status.paused = false;
    status.phase = "resuming";
  });

  setHandler(cancelSettlementSignal, ({ reason }) => {
    log.warn("Settlement cancelled", { reason, workflowId });
    cancelled = true;
    cancelReason = reason;
    status.cancelled = true;
    status.phase = "cancelled";
  });

  setHandler(getSettlementStatusQuery, () => ({ ...status }));

  try {
    // Phase 1: Fetch unsettled transactions
    status.phase = "fetching_transactions";
    log.info("Fetching unsettled transactions", {
      date: input.settlementDate,
      batchId: input.batchId,
    });
    const transactions = await fetchUnsettledTransactions({
      date: input.settlementDate,
      currency: input.currency,
    });

    if (cancelled) {
      return {
        success: false,
        batchId: input.batchId,
        report: `Cancelled: ${cancelReason}`,
      };
    }

    // Phase 2: Group by agent
    status.phase = "grouping_by_agent";
    const agentGroups = await groupTransactionsByAgent(transactions);
    status.totalAgents = agentGroups.length;

    // Phase 3: Calculate settlements
    status.phase = "calculating_settlements";
    const settlements = await calculateAgentSettlements(agentGroups);

    // Phase 4: Validate amounts
    status.phase = "validating_amounts";
    const validationResult = await validateSettlementAmounts(settlements);
    if (!validationResult.valid) {
      status.errors.push(...validationResult.errors);
      throw new Error(
        `Settlement validation failed: ${validationResult.errors.join(", ")}`
      );
    }

    if (input.dryRun) {
      log.info("Dry run complete — no transfers executed", { workflowId });
      const report = await generateSettlementReport({
        batchId: input.batchId,
        settlements,
        dryRun: true,
      });
      return { success: true, batchId: input.batchId, report };
    }

    // Phase 5: Execute transfers (with pause support)
    status.phase = "executing_transfers";
    for (let i = 0; i < settlements.length; i++) {
      // Wait if paused
      if (paused) {
        await condition(() => !paused, "1 hour");
      }
      if (cancelled) {
        break;
      }

      await executeSettlementTransfers([settlements[i]]);
      status.agentsProcessed = i + 1;
      status.totalAmountSettled += settlements[i].amount;
    }

    if (cancelled) {
      return {
        success: false,
        batchId: input.batchId,
        report: `Cancelled after ${status.agentsProcessed} agents`,
      };
    }

    // Phase 6: Mark transactions as settled
    status.phase = "marking_settled";
    await markTransactionsAsSettled({
      batchId: input.batchId,
      transactionIds: transactions.map((t: any) => t.id),
    });

    // Phase 7: Generate report
    status.phase = "generating_report";
    const report = await generateSettlementReport({
      batchId: input.batchId,
      settlements,
      dryRun: false,
    });

    // Phase 8: Notify agents
    status.phase = "notifying_agents";
    await notifyAgentsOfSettlement({
      settlements,
      reportUrl: `https://app.insureportal.ng/settlements/${input.batchId}`,
    });

    // Phase 9: Archive
    status.phase = "archiving";
    await archiveSettlementBatch({
      batchId: input.batchId,
      report,
      date: input.settlementDate,
    });

    status.phase = "completed";
    log.info("Settlement workflow completed", {
      workflowId,
      batchId: input.batchId,
      agentsSettled: status.agentsProcessed,
      totalAmount: status.totalAmountSettled,
    });

    return { success: true, batchId: input.batchId, report };
  } catch (err: any) {
    status.phase = "failed";
    status.errors.push(err.message);
    log.error("Settlement workflow failed", { workflowId, error: err.message });
    throw err;
  }
}

// ── Float Replenishment Workflow ──────────────────────────────────────────────
export interface FloatReplenishmentInput {
  agentId: number;
  requestedAmount: number;
  currency: string;
  requestId: string;
}

const {
  checkAgentFloatBalance,
  approveFloatReplenishment,
  executeFloatTransfer,
  notifyAgentOfFloat,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { maximumAttempts: 3 },
});

export async function FloatReplenishmentWorkflow(
  input: FloatReplenishmentInput
): Promise<{ approved: boolean; transferRef: string }> {
  const balance = await checkAgentFloatBalance(input.agentId);

  if (balance.pendingRequests > 0) {
    log.warn("Agent has pending float requests", {
      agentId: input.agentId,
      pending: balance.pendingRequests,
    });
  }

  // Auto-approve if below 20% threshold
  const autoApprove = balance.currentBalance < balance.minBalance * 0.2;
  const approved = autoApprove
    ? true
    : await approveFloatReplenishment({
        agentId: input.agentId,
        requestId: input.requestId,
        amount: input.requestedAmount,
        currentBalance: balance.currentBalance,
      });

  if (!approved) {
    return { approved: false, transferRef: "" };
  }

  const transferRef = await executeFloatTransfer({
    agentId: input.agentId,
    amount: input.requestedAmount,
    currency: input.currency,
    requestId: input.requestId,
  });

  await notifyAgentOfFloat({
    agentId: input.agentId,
    amount: input.requestedAmount,
    currency: input.currency,
    transferRef,
  });

  return { approved: true, transferRef };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Sprint 82: Billing Provisioning Workflow
// 7-step workflow with rollback on failure
// ═══════════════════════════════════════════════════════════════════════════════



// ═══════════════════════════════════════════════════════════════════════════
// INSURANCE POLICY BINDING WORKFLOW
// Insurance Policy Binding Workflow
// ═══════════════════════════════════════════════════════════════════════════

export interface InsurancePolicyBindingInput {
  quoteId: number;
  customerId: number;
  agentId?: number;
  productId: number;
  sumInsured: number;
  premiumAmount: number;
  durationMonths: number;
  paymentRef: string;
  coverageStartDate: string;
  beneficiaryName?: string;
}

export interface InsurancePolicyBindingResult {
  success: boolean;
  policyId?: number;
  policyNumber?: string;
  steps: Array<{ step: string; status: string; details?: any; error?: string }>;
  rollbackPerformed: boolean;
  duration: string;
}

const cancelPolicyBindingSignal = defineSignal("cancelPolicyBinding");
const policyBindingStepQuery = defineQuery<string>("policyBindingStep");

/**
 * InsurancePolicyBindingWorkflow — binds an insurance policy after quote acceptance.
 *
 * Steps:
 *   1. validateQuote — confirm quote is still valid and not expired
 *   2. runUnderwriting — AI risk scoring + actuarial review
 *   3. collectPremium — TigerBeetle premium transfer (customer → insurer pool)
 *   4. createPolicy — write policy record to PostgreSQL
 *   5. issueCertificate — generate policy certificate PDF
 *   6. notifyStakeholders — SMS/email to customer, agent, insurer
 *   7. emitPolicyEvent — Fluvio event for downstream systems
 *
 * Compensation (rollback):
 *   - If collectPremium succeeds but createPolicy fails → refund premium
 *   - If createPolicy succeeds but issueCertificate fails → mark policy pending
 */
export async function InsurancePolicyBindingWorkflow(
  input: InsurancePolicyBindingInput
): Promise<InsurancePolicyBindingResult> {
  const startTime = Date.now();
  let cancelled = false;
  let currentStep = "initializing";
  const completedSteps: string[] = [];
  const stepResults: Array<{ step: string; status: string; details?: any; error?: string }> = [];
  let policyId: number | undefined;
  let policyNumber: string | undefined;

  setHandler(cancelPolicyBindingSignal, () => {
    cancelled = true;
    log.info("Policy binding cancellation requested", { quoteId: input.quoteId });
  });
  setHandler(policyBindingStepQuery, () => currentStep);

  const steps = [
    {
      name: "validate_quote",
      fn: () => journeyActivities.validateInsuranceQuote({
        quoteId: input.quoteId,
        customerId: input.customerId,
        productId: input.productId,
        premiumAmount: input.premiumAmount,
      }),
    },
    {
      name: "run_underwriting",
      fn: () => journeyActivities.runUnderwritingCheck({
        customerId: input.customerId,
        productId: input.productId,
        sumInsured: input.sumInsured,
        agentId: input.agentId,
      }),
    },
    {
      name: "collect_premium",
      fn: () => journeyActivities.collectInsurancePremium({
        customerId: input.customerId,
        agentId: input.agentId,
        productId: input.productId,
        premiumAmount: input.premiumAmount,
        paymentRef: input.paymentRef,
      }),
    },
    {
      name: "create_policy",
      fn: () => journeyActivities.createInsurancePolicy({
        quoteId: input.quoteId,
        customerId: input.customerId,
        agentId: input.agentId,
        productId: input.productId,
        sumInsured: input.sumInsured,
        premiumAmount: input.premiumAmount,
        durationMonths: input.durationMonths,
        coverageStartDate: input.coverageStartDate,
        paymentRef: input.paymentRef,
        beneficiaryName: input.beneficiaryName,
      }),
    },
    {
      name: "issue_certificate",
      fn: () => journeyActivities.issuePolicyCertificate({
        policyId: policyId!,
        customerId: input.customerId,
      }),
    },
    {
      name: "notify_stakeholders",
      fn: () => journeyActivities.notifyPolicyStakeholders({
        policyId: policyId!,
        policyNumber: policyNumber!,
        customerId: input.customerId,
        agentId: input.agentId,
        premiumAmount: input.premiumAmount,
        eventType: "policy.bound",
      }),
    },
    {
      name: "emit_policy_event",
      fn: () => journeyActivities.emitInsuranceEvent({
        topic: "policy-events",
        eventType: "policy.bound",
        entityId: String(policyId),
        payload: {
          policyId,
          policyNumber,
          customerId: input.customerId,
          productId: input.productId,
          premiumAmount: input.premiumAmount,
        },
      }),
    },
  ];

  for (const step of steps) {
    if (cancelled) {
      log.warn("Policy binding cancelled", { step: step.name, quoteId: input.quoteId });
      break;
    }
    currentStep = step.name;
    log.info("Executing policy binding step", { step: step.name, quoteId: input.quoteId });

    try {
      const result = await step.fn();
      completedSteps.push(step.name);
      stepResults.push({ step: step.name, status: "completed", details: result });

      // Capture policy ID and number from create_policy step
      if (step.name === "create_policy" && result && "policyId" in result) {
        policyId = result.policyId;
        policyNumber = result.policyNumber;
      }
    } catch (error) {
      const errMsg = (error as Error).message || "Unknown error";
      stepResults.push({ step: step.name, status: "failed", error: errMsg });
      log.error("Policy binding step failed — initiating compensation", {
        step: step.name, error: errMsg, quoteId: input.quoteId,
      });

      // Compensation: rollback in reverse order
      for (let i = completedSteps.length - 1; i >= 0; i--) {
        currentStep = `rollback_${completedSteps[i]}`;
        try {
          await journeyActivities.compensatePolicyBindingStep({
            step: completedSteps[i],
            quoteId: input.quoteId,
            policyId,
            paymentRef: input.paymentRef,
            customerId: input.customerId,
            premiumAmount: input.premiumAmount,
          });
          log.info("Compensation completed", { step: completedSteps[i] });
        } catch (rbErr) {
          log.error("Compensation failed — manual intervention required", {
            step: completedSteps[i], error: (rbErr as Error).message,
          });
        }
      }

      return {
        success: false,
        steps: stepResults,
        rollbackPerformed: true,
        duration: `${Date.now() - startTime}ms`,
      };
    }
  }

  return {
    success: !cancelled,
    policyId,
    policyNumber,
    steps: stepResults,
    rollbackPerformed: false,
    duration: `${Date.now() - startTime}ms`,
  };
}

// ── Billing Provisioning Workflow (Sprint 82) ────────────────────────────────
const {
  validateTenantForBilling,
  createBillingConfig,
  createTigerBeetleAccounts,
  provisionKafkaTopics,
  assignBillingRoles,
  configureReconciliation,
  activateBilling,
  rollbackBillingStep,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1s",
    backoffCoefficient: 2,
    maximumInterval: "30s",
  },
});

/**
 * Durable tenant billing provisioning: runs the seven real provisioning steps
 * and compensates completed steps in reverse order on failure.
 */
export async function BillingProvisioningWorkflow(input: {
  tenantId: number;
  billingModel: "revenue_share" | "subscription" | "hybrid";
  customConfig?: {
    revenueShareConfig?: unknown;
    subscriptionConfig?: unknown;
    hybridConfig?: unknown;
    currency?: string;
  };
  provisionedBy: number;
  region?: string;
}): Promise<{ success: boolean; configId: number }> {
  const completedSteps: string[] = [];
  let configId = 0;
  try {
    await validateTenantForBilling({ tenantId: input.tenantId });
    completedSteps.push("validate_tenant");

    const config = await createBillingConfig({
      tenantId: input.tenantId,
      billingModel: input.billingModel,
      revenueShareConfig: input.customConfig?.revenueShareConfig,
      subscriptionConfig: input.customConfig?.subscriptionConfig,
      hybridConfig: input.customConfig?.hybridConfig,
      currency: input.customConfig?.currency,
      provisionedBy: input.provisionedBy,
    });
    configId = config.configId;
    completedSteps.push("create_billing_config");

    await createTigerBeetleAccounts({ tenantId: input.tenantId });
    completedSteps.push("create_tigerbeetle_accounts");

    await provisionKafkaTopics({ tenantId: input.tenantId });
    completedSteps.push("provision_kafka_topics");

    await assignBillingRoles({
      tenantId: input.tenantId,
      userId: input.provisionedBy,
    });
    completedSteps.push("assign_billing_roles");

    await configureReconciliation({
      tenantId: input.tenantId,
      region: input.region,
    });
    completedSteps.push("configure_reconciliation");

    await activateBilling({
      tenantId: input.tenantId,
      activatedBy: input.provisionedBy,
    });
    completedSteps.push("activate_billing");

    return { success: true, configId };
  } catch (err) {
    // Compensate completed steps in reverse order (durable rollback).
    for (const step of [...completedSteps].reverse()) {
      await rollbackBillingStep({
        tenantId: input.tenantId,
        step,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }
}

// ─── Q-wave Q1 (2026-09-25): freemium-upgrade reminder journey ───────────────
// Started by embeddedPartnerFactory.enrollFreemium via startFreemiumUpgrade-
// Reminder (server/temporal.ts). Sleeps for the reminder delay, then records
// the reminder through the activity above. workflowId is deterministic
// (`freemium-upgrade-reminder-<enrollmentId>`) so duplicate enrollments cannot
// double-fire.
const { sendFreemiumUpgradeReminder } = proxyActivities<{
  sendFreemiumUpgradeReminder(input: {
    enrollmentId: number;
    customerId: number;
  }): Promise<{ reminded: boolean }>;
}>({ startToCloseTimeout: "1 minute" });

export interface FreemiumUpgradeReminderInput {
  enrollmentId: number;
  customerId: number;
  /** Days after enrollment before the upgrade reminder fires. */
  reminderDelayDays: number;
}

export async function FreemiumUpgradeReminderWorkflow(
  input: FreemiumUpgradeReminderInput
): Promise<{ reminded: boolean }> {
  const days = Math.min(Math.max(input.reminderDelayDays, 1), 30);
  await sleep(`${days} days`);
  return sendFreemiumUpgradeReminder({
    enrollmentId: input.enrollmentId,
    customerId: input.customerId,
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// W31: Lakehouse Medallion Workflow
// Orchestrates bronze → silver → gold → sync → freshness with retries and DLQ.
// ═══════════════════════════════════════════════════════════════════════════════

const {
  runBronzeJob,
  runSilverPolicyJob,
  runSilverClaimJob,
  runSilverPaymentJob,
  runGoldLossRatioJob,
  runGoldClaimsKpiJob,
  runGoldDashboardJob,
  runSyncDashboardJob,
  runFreshnessJob,
  sendToLakehouseDLQ,
} = proxyActivities<typeof lakehouseActivities>({
  startToCloseTimeout: "10 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "5s",
    backoffCoefficient: 2,
    maximumInterval: "60s",
  },
});

export interface LakehouseWorkflowInput {
  triggeredBy: "cron" | "manual" | "backfill";
  backfillDate?: string;
}

export interface LakehouseWorkflowResult {
  success: boolean;
  phases: Array<{ phase: string; rows: number; durationMs: number; error?: string }>;
  totalRows: number;
  totalDurationMs: number;
}

export async function LakehouseMedallionWorkflow(
  input: LakehouseWorkflowInput
): Promise<LakehouseWorkflowResult> {
  const startTime = Date.now();
  const phases: LakehouseWorkflowResult["phases"] = [];
  let totalRows = 0;

  const runPhase = async (
    name: string,
    fn: () => Promise<{ rows: number; durationMs: number }>
  ) => {
    try {
      const result = await fn();
      phases.push({ phase: name, rows: result.rows, durationMs: result.durationMs });
      totalRows += result.rows;
      log.info(`Lakehouse phase ${name} completed`, { rows: result.rows, durationMs: result.durationMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      phases.push({ phase: name, rows: 0, durationMs: 0, error: msg });
      log.error(`Lakehouse phase ${name} failed`, { error: msg });
      await sendToLakehouseDLQ({
        job: name,
        error: msg,
        payload: input,
      });
      // Re-throw to fail the workflow — Temporal will retry per policy
      throw err;
    }
  };

  await runPhase("bronze", runBronzeJob);
  await runPhase("silver-policy", runSilverPolicyJob);
  await runPhase("silver-claim", runSilverClaimJob);
  await runPhase("silver-payment", runSilverPaymentJob);
  await runPhase("gold-loss-ratio", runGoldLossRatioJob);
  await runPhase("gold-claims-kpi", runGoldClaimsKpiJob);
  await runPhase("gold-dashboard", runGoldDashboardJob);
  await runPhase("sync-dashboard", runSyncDashboardJob);
  await runPhase("freshness", runFreshnessJob);

  const totalDurationMs = Date.now() - startTime;
  log.info("Lakehouse medallion workflow completed", {
    totalRows,
    totalDurationMs,
    triggeredBy: input.triggeredBy,
  });

  return {
    success: true,
    phases,
    totalRows,
    totalDurationMs,
  };
}
