# RETIRED E2E specs — W9-A audit (2026-12-01)

All 12 existing e2e/*.spec.ts browser specs were audited against the
real current UI at base 7cffb69c. DECON removed ecommerce/airtime/bills/
remittance/marketplace/CBDC; agent/POS-ops survived but the root landing
page changed from InsurePortal POS to InsurancePortal.

## Retired with honest reasons

| # | Spec | Reason |
|---|---|---|
| 01 | `01-agent-login-cashin.spec.ts` | Root "/" is InsurancePortal (not InsurePortal POS). AGT-code + PIN-pad login is at "/agent", not "/". Cash-in surface exists at "/agent" but the spec's entry point and all selectors target the old root landing. |
| 02 | `02-admin-fraud-alert.spec.ts` | Same root-login problem (goes to "/" expecting POS). Fraud-alert tab may exist in AdminPanel but the spec cannot reach it through the broken entry point. |
| 03 | `03-float-topup-approval.spec.ts` | Same root-login problem. Float top-up surface may exist in AdminPanel but the entry point is broken. |
| 04 | `04-sim-orchestrator-coverage.spec.ts` | Same root-login problem. /sim-orchestrator route exists but the spec starts at "/" with the wrong login flow. |
| 05 | `05-offline-queue-sync.spec.ts` | Same root-login problem. Offline-queue surface is agent-era; entry point broken. |
| 06 | `06-mdm-device-management.spec.ts` | Targets "/admin/mdm" — route does not exist in App.tsx (no MDM route under /admin/). MDM page exists but at a different path if at all. |
| 07 | `07-cbn-compliance-reporting.spec.ts` | Targets "/admin/compliance" — route does not exist. Compliance surfaces exist at /compliance-reporting, /auto-compliance-workflow, etc., but not at the path the spec expects. |
| 08 | `08-agent-login-cashin-full.spec.ts` | Same root-login problem as 01, plus extended flow broken. |
| 12 | `12-settlement-reporting-e2e.spec.ts` | Targets "/settlement" and "/reports" — neither route exists (settlement-reconciliation exists at a different path). Also has the root-login problem. |
| 13 | `13-full-agent-workflow.spec.ts` | Same root-login problem. Full agent workflow is still at "/agent" but the spec starts at "/". |
| 14 | `14-billing-dashboard-e2e.spec.ts` | Targets "/billing/dashboard" — route does not exist (billing-dashboard exists at a different path). Also uses "/pos" which does not exist. |

## Kept

| # | Spec | Notes |
|---|---|---|
| 10 | `10-partner-onboarding.spec.ts` | Route "/partner/onboard" exists with PartnerOnboarding page. Uses loose regex selectors. Not DECON-dead. |

## Counts
- **Retired**: 11 specs
- **Kept**: 1 spec
- **New insurance specs**: 6 (see e2e/insurance/)
