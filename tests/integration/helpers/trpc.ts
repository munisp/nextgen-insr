/**
 * trpc.ts — integration test tRPC helpers.
 *
 * Composes the REAL routers under their production path names (see
 * server/routers.ts) using the REAL router() factory from server/_core/trpc,
 * so calls pass through the full production middleware chain
 * (observability -> sidecar -> requireUser -> requirePermify / requireAdmin).
 *
 * Auth is mocked at the context level: callerFor(user) builds a TrpcContext
 * with the given user (or null for anonymous), matching the shape produced by
 * server/_core/context.ts.
 */
// L-wave (2026-09-19): ecosystem/tenancy routers under test — same mount
// paths as production (server/routers.ts).
import { apiKeyManagementRouter } from "../../../server/routers/apiKeyManagement";
import { adminDashboardRouter } from "../../../server/routers/adminDashboard";
import { pbacManagementRouter } from "../../../server/routers/pbacManagement";
import {
  p2pPoolsRouter,
  groupInsuranceRouter,
  bancassuranceRouter,
  // M-wave (W1, 2026-09-19): cvClaims under test (auto-approve flip removed).
  cvClaimsRouter,
  // Q-wave Q3 (2026-09-25): telematics UBI + usage cover under the real
  // middleware chain — production mount paths (server/routers.ts).
  telematicsRouter,
  usageCoverRouter,
} from "../../../server/routers/innovationRouters";
import { insuranceProductCatalogRouter } from "../../../server/routers/insuranceProductCatalog";
// M-wave (W1, 2026-09-19): journey triggers under the real middleware chain.
import { insuranceJourneyOrchestratorV2Router } from "../../../server/routers/insuranceJourneyOrchestratorV2";
// N-wave (2026-09-19): V1 orchestrator under test (generic-trigger J03 /
// staff-context smuggle closure).
import { insuranceJourneyOrchestratorRouter } from "../../../server/routers/insuranceJourneyOrchestrator";
import { expect } from "vitest";
import { TRPCError } from "@trpc/server";
import { router } from "../../../server/_core/trpc";
import type { TrpcContext } from "../../../server/_core/context";
import type { User } from "../../../drizzle/schema";
import { disputeRefundRouter } from "../../../server/routers/disputeRefund";
// 2026-11-29 (DECON): airtimeVending/billPayments unmounted — routers
// deleted as non-insurance verticals (decon-audit REMOVE class).
import { txMonitorRouter } from "../../../server/routers/txMonitor";
import { managementRouter } from "../../../server/routers/management";
import { mlScoringServiceRouter } from "../../../server/routers/mlScoringService";
import { amlScreeningRouter } from "../../../server/routers/amlScreening";
import { agentFloatTransferRouter } from "../../../server/routers/agentFloatTransfer";
import { transactionsRouter } from "../../../server/routers/transactions";
import { insuranceWorkflowsRouter } from "../../../server/routers/insuranceWorkflows";
import { memberChannelRouter } from "../../../server/routers/memberChannel";
import { agentRouter } from "../../../server/routers/agent";
import { multiTenantIsolationRouter } from "../../../server/routers/multiTenantIsolation";
import { pinResetRouter } from "../../../server/routers/pinReset";
import { encryptedFieldsRouter } from "../../../server/routers/encryptedFieldsCrud";
import { tenantAdminRouter } from "../../../server/routers/tenantAdmin";
import { commissionPayoutsRouter } from "../../../server/routers/commissionPayouts";
import { premiumTopUpRouter } from "../../../server/routers/premiumTopUp";
import { agentFloatInsuranceClaimsRouter } from "../../../server/routers/agentFloatInsuranceClaims";
import { auditComplianceRouter } from "../../../server/routers/auditCompliance";
import { gdprDashboardRouter } from "../../../server/routers/gdprDashboard";
import { fxRatesRouter } from "../../../server/routers/fxRates";
import { mobileMoneyRouter } from "../../../server/routers/mobileMoney";
import { billingLedgerRouter } from "../../../server/routers/billingLedger";
import { dbSchemaPushRouter } from "../../../server/routers/dbSchemaPush";
import { securityAuditRouter } from "../../../server/routers/securityAudit";
import { actuarialEngineRouter } from "../../../server/routers/actuarialEngine";
import { analyticsDashboardRouter } from "../../../server/routers/analyticsDashboard";
import { agentFloatForecastingRouter } from "../../../server/routers/agentFloatForecasting";
import { weeklyReportsRouter } from "../../../server/routers/weeklyReports";
import { systemHealthMonitorRouter } from "../../../server/routers/systemHealthMonitor";
import { networkStatusDashboardRouter } from "../../../server/routers/networkStatusDashboard";
import { ussdAnalyticsRouter } from "../../../server/routers/ussdAnalytics";
import { complianceChatbotRouter } from "../../../server/routers/complianceChatbot";
import { promotionsRouter } from "../../../server/routers/promotions";
import { merchantRouter } from "../../../server/routers/merchant";
import { merchantOnboardingPortalRouter } from "../../../server/routers/merchantOnboardingPortal";
import { merchantKycOnboardingRouter } from "../../../server/routers/merchantKycOnboarding";
import { merchantPayoutSettlementRouter } from "../../../server/routers/merchantPayoutSettlement";
import { merchantPaymentsRouter } from "../../../server/routers/merchantPayments";
import { agentKycRouter } from "../../../server/routers/agentKyc";
import { agentOnboardingRouter } from "../../../server/routers/agentOnboarding";
import { terminalLeasingRouter } from "../../../server/routers/terminalLeasing";
import { agentSuspensionWorkflowRouter } from "../../../server/routers/agentSuspensionWorkflow";
import { agentOnboardingWizardRouter } from "../../../server/routers/agentOnboardingWizard";
// P-wave perf (2026-09-19): presigned-upload endpoint under the real
// middleware chain — production mount path (server/routers.ts:832).
import { documentManagementRouter } from "../../../server/routers/documentManagement";
// Q-wave Q2 (2026-09-25): parametric engine under the real middleware chain,
// production mount path (server/routers.ts).
import { parametricEngineRouter } from "../../../server/routers/parametricEngine";
// Q4 health & retention wave (2026-09-25).
import { careRetentionRouter } from "../../../server/routers/careRetention";
import { providerPortalRouter } from "../../../server/routers/providerPortal";

// Same mount paths as server/routers.ts (production appRouter).
export const integrationRouter = router({
  // L-wave (2026-09-19, L-S/L-P fixes): production mount paths.
  apiKeyManagement: apiKeyManagementRouter,
  adminDashboard: adminDashboardRouter,
  pbacManagement: pbacManagementRouter,
  p2pPools: p2pPoolsRouter,
  // Q-wave Q3 (2026-09-25): production mount paths (server/routers.ts).
  telematics: telematicsRouter,
  usageCover: usageCoverRouter,
  insuranceProductCatalog: insuranceProductCatalogRouter,
  groupInsurance: groupInsuranceRouter,
  bancassurance: bancassuranceRouter,
  // M-wave (W1, 2026-09-19): production mount paths (server/routers.ts).
  journeyOrchestratorV2: insuranceJourneyOrchestratorV2Router,
  // N-wave (2026-09-19): production mount path (server/routers.ts:1154).
  insuranceJourneyOrchestrator: insuranceJourneyOrchestratorRouter,
  cvClaims: cvClaimsRouter,
  disputeRefund: disputeRefundRouter,
  agentFloatTransfer: agentFloatTransferRouter,
  // Imported and mounted (same path as production) so the suite can never
  // again miss a module-level SyntaxError in this money path (F-01 boot blocker).
  transactions: transactionsRouter,
  txMonitor: txMonitorRouter,
  management: managementRouter,
  mlScoring: mlScoringServiceRouter,
  amlScreening: amlScreeningRouter,
  insuranceWorkflows: insuranceWorkflowsRouter,
  memberChannel: memberChannelRouter,
  agent: agentRouter,
  multiTenantIsolation: multiTenantIsolationRouter,
  pinReset: pinResetRouter,
  // DD-TSSEC (A7-6): mounted under the production path so the owner-or-admin
  // contract is exercised through the real middleware chain.
  encryptedFields: encryptedFieldsRouter,
  tenantAdmin: tenantAdminRouter,
  // F-02: additional money paths under the real middleware chain.
  commissionPayouts: commissionPayoutsRouter,
  premiumTopUp: premiumTopUpRouter,
  // I-wave (AB-8): production mount path.
  agentFloatInsuranceClaims: agentFloatInsuranceClaimsRouter,
  auditCompliance: auditComplianceRouter,
  gdprDashboard: gdprDashboardRouter,
  // Provider-integration routers (F-02) — same mount paths as production.
  fxRates: fxRatesRouter,
  mobileMoney: mobileMoneyRouter,
  // F-12 (wave-3): rewired-from-mockware routers under test — same mount paths
  // as production.
  billingLedger: billingLedgerRouter,
  dbSchemaPush: dbSchemaPushRouter,
  securityAudit: securityAuditRouter,
  // F-11: actuarial pricing engine (admin-gated, advisory, read-only).
  actuarialEngine: actuarialEngineRouter,
  // F-12 (wave-5, B16): real-aggregate analytics surfaces.
  analyticsDashboard: analyticsDashboardRouter,
  // B17 (zero-undelivered-scope): real trailing-average float forecasting.
  agentFloatForecasting: agentFloatForecastingRouter,
  // B7: weekly report document engine — same mount path as production.
  weeklyReports: weeklyReportsRouter,
  // B14: carrier telemetry views — same mount path as production.
  networkStatusDashboard: networkStatusDashboardRouter,
  // B8/B9/B10: observability telemetry surfaces — same mount path as
  // production (healthMonitor: systemHealthMonitorRouter in server/routers.ts).
  healthMonitor: systemHealthMonitorRouter,
  // B12 + B13 (wave-2c): same mount paths as production.
  ussdAnalytics: ussdAnalyticsRouter,
  complianceChatbot: complianceChatbotRouter,
  // H-wave (2026-09): promotions redeem path under the real middleware chain.
  promotions: promotionsRouter,
  // G1 fix-wave (2026-06): merchant-onboarding routers under the REAL
  // middleware chain, same mount paths as production (server/routers.ts).
  merchant: merchantRouter,
  merchantOnboardingPortal: merchantOnboardingPortalRouter,
  merchantKycOnboarding: merchantKycOnboardingRouter,
  merchantPayoutSettlement: merchantPayoutSettlementRouter,
  merchantPayments: merchantPaymentsRouter,
  // G3 (agent-onboarding audit): same mount paths as production.
  agentKyc: agentKycRouter,
  agentOnboarding: agentOnboardingRouter,
  terminalLeasing: terminalLeasingRouter,
  agentSuspensionWorkflow: agentSuspensionWorkflowRouter,
  // H-wave: same mount path as production (routers.ts:845).
  agentOnboardingWizard: agentOnboardingWizardRouter,
  // P-wave perf (2026-09-19): production mount path (routers.ts:832).
  documentManagement: documentManagementRouter,
  // Q-wave Q2 (2026-09-25): production mount path (server/routers.ts).
  parametricEngine: parametricEngineRouter,
  // Q4 health & retention wave (2026-09-25): production mount paths
  // (server/routers.ts, appRouter tail).
  careRetention: careRetentionRouter,
  providerPortal: providerPortalRouter,
});

export type IntegrationRouter = typeof integrationRouter;

export type TestUser = Pick<User, "id" | "email" | "name" | "role"> & {
  /** Optional tenant assignment; undefined/null = platform-level (unscoped). */
  tenantId?: number | null;
  /** G1 fix-wave: merchant identity binding (merchants.keycloakSub). */
  keycloakSub?: string;
};

// 2026-09-19 (L-wave, L-S-3): shared staff fixtures now carry a keycloakSub —
// claims adjudication/settlement SoD compares Keycloak identities and fails
// closed when the caller's identity is unverifiable.
export const adminUser: TestUser = {
  id: 91001,
  email: "admin@integration.local",
  name: "Integration Admin",
  role: "admin",
  keycloakSub: "kc-integration-admin-91001",
};

export const regularUser: TestUser = {
  id: 91002,
  email: "agent@integration.local",
  name: "Integration Agent",
  role: "user",
  keycloakSub: "kc-integration-agent-91002",
};

/**
 * Second staff identity for maker-checker flows (F7-2): payout approve /
 * process must be executed by a DIFFERENT staff user than the requester.
 */
export const approverUser: TestUser = {
  id: 91003,
  email: "approver@integration.local",
  name: "Integration Approver",
  role: "admin",
  keycloakSub: "kc-integration-approver-91003",
};

/**
 * Build a caller for the given user (null = anonymous). The context matches
 * server/_core/context.ts: { req, res, user }.
 */
export function callerFor(user: TestUser | null, requestId?: string) {
  const ctx = {
    user: user as User | null,
    req: {
      headers: requestId ? { "x-request-id": requestId } : {},
    } as unknown as TrpcContext["req"],
    res: {
      cookie: () => undefined,
      clearCookie: () => undefined,
    } as unknown as TrpcContext["res"],
    requestId: requestId ?? "integration-test-request",
  };
  return integrationRouter.createCaller(ctx);
}

// ── Per-file assertion counter ────────────────────────────────────────────────
// Suite runs with isolate:false in a single fork, so module state persists
// across files; each file resets the counter in a beforeAll hook and reports
// it in afterAll.
let assertionCount = 0;

export function resetAssertionCount(): void {
  assertionCount = 0;
}

export function getAssertionCount(): number {
  return assertionCount;
}

/** expect() wrapper that counts assertions for the per-file report. */
export function expectCounted<T>(actual: T) {
  assertionCount++;
  return expect(actual);
}

/**
 * Assert that a tRPC call rejects with a TRPCError carrying the given code.
 * Counts as 3 assertions (threw, instance, code).
 */
export async function expectTrpcError(
  call: Promise<unknown>,
  code:
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "BAD_REQUEST"
    | "PRECONDITION_FAILED"
    | "NOT_IMPLEMENTED"
    | "INTERNAL_SERVER_ERROR"
    | "CONFLICT"
): Promise<TRPCError> {
  try {
    await call;
  } catch (err) {
    assertionCount++;
    expect(err).toBeInstanceOf(TRPCError);
    assertionCount++;
    expect((err as TRPCError).code).toBe(code);
    return err as TRPCError;
  }
  assertionCount++;
  expect.unreachable(`Expected TRPCError with code ${code} but the call succeeded`);
  throw new Error("unreachable");
}
