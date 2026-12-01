# T-DECON-1 — customer-portal-full capability matrix (2026-12-01, W8-A item 2)

`customer-portal-full/` is the DECON-era standalone duplicate app (own
Express server `server.cjs` with ~421 routes, own React client with 150
pages, own Dockerfile/docker-compose, JWT/bcrypt auth). The main app has
since absorbed its member-facing capabilities as REAL member* tRPC routers
(server/routers/member*.ts — each header cites its customer-portal-full
origin) and /member/* pages. The directory is referenced NOWHERE in the main
build: not in package.json workspaces, docker-compose.yml, CI workflows,
Dockerfiles, or any main-app import (verified by grep at removal).

Disposition: **REMOVE the entire tree** (no redirects needed — no main-app
route ever pointed at it; the live member surface is /member/*). Removal is
staged by W8-A as a tree deletion (see w8a-report deletions section).

## Member capabilities (My* pages) → real equivalents → REMOVE

| customer-portal-full page | Real main-app surface |
|---|---|
| MyAccount / Profile | /member/profile (MemberProfile.tsx) |
| MyApplications | /member/* onboarding (MemberOnboarding) |
| MyBeneficiaries | /member/beneficiaries (MemberBeneficiaries.tsx) |
| MyBills / MyMobileMoney / MyAirtime | /member/bills-fx (MemberFx) / member rails routers |
| MyClaims / FileClaim | /member/claims (MemberClaims.tsx) + real memberClaims router |
| MyDisputes / MyDisputeDetail | /member/disputes (MemberDisputes.tsx) |
| MyEndorsements | /member/endorsements (MemberEndorsements.tsx) |
| MyFeedback | member feedback router (memberFeedback.ts) |
| MyIdentity / KYCStatus | /member/identity (MemberIdentity.tsx, 9-state machine) |
| MyLoyalty / LoyaltyProgram / LoyaltyRewards | /member/loyalty (MemberLoyalty.tsx) |
| MyOnboarding | /member onboarding flow |
| MyPhone | member phone router (memberPhoneApi → mounted) |
| MyPolicies / Policies | /member/policies (MemberPolicies.tsx) |
| MyPremiums / PayPremium / Payments | /member/payments (MemberPayments.tsx, W7-B6 real Paystack) |
| MyQuotes / PremiumCalculator | /member/quotes (MemberQuotes.tsx) + W8-A /member/checkout |
| MyReferrals / ReferralProgram / Referrals | /member/referrals (MemberReferrals.tsx) |
| MyRenewals / PolicyRenewal | /member/renewals (MemberRenewals.tsx) |
| MySavings / SavingsInvestment | /member/savings (MemberSavings.tsx) |
| Notifications | /member/notifications (MemberNotifications.tsx) |
| Support / SupportTicket | /member/support (MemberSupport.tsx) |
| Wallet / DigitalWallet | /member/wallet (MemberWallet.tsx) |
| ParametricCoverage / ParametricInsurance | /member/parametric (MemberParametric.tsx) |
| WhatsAppIntegration | whatsapp-bot (W8-A item 3 real flows) |

## Non-member (admin/agent/enterprise) pages → covered by main-app admin
surfaces (SuperAdminPortal, ManagementPortal, AgentPortal, InsurancePortal,
actuarial/compliance/analytics routers) or template mockware with no real
backend anywhere — REMOVED with the tree; no main-app route referenced them:
ABTestingFramework, AIAdvisor, AIClaimsAdjudication, AIKnowledgeAssistant,
ActuarialModule, AdminConfigCenter, AdminPolicyCreation,
AgentCommissionManagement, AgentPerformance, AgentPortal,
AgriculturalInsuranceSuite, AgriculturalUnderwriting, Analytics, AuditLogs,
AuditTrailSystem, Auth, Bancassurance(+Portal), BatchProcessingEngine,
BlockchainStatus, BrokerAPIManagement, Chatbot, ChurnPrediction, Claims,
ClaimsAdjudicationEngine, ClaimsEvidence, ClaimsTimeline, ClaimsTracker,
Commission, Communication, ComplianceMonitoring, ComponentShowcase,
Customer360View, CustomerFeedbackLoop, CustomerManagement, Dashboard,
DigitalConsumerProducts, DisasterRecoveryModule, DocumentManagementSystem,
DocumentScanner, DrivingScore, DynamicPricing, ERPNextIntegration,
EmbeddedDistributionPlatform, EmbeddedInsurance, EmergencySOS,
ExecutiveDashboard, FamilyCoverage, FamilyPolicies, FinancialWellness,
FraudAlerts, FraudNetworkVisualization, FreemiumUpgrade, FxRates,
Gamification, GeospatialMap, GigEconomy, GroupLifeAdmin, HealthWellness,
Home, IFRS17Dashboard, InsuranceApplication, InsuranceLiteracyHub,
InsuranceMarketplace, InsuranceProducts, InsuranceRadar, InsuranceScore,
InsuranceTechInnovations, KnowledgeGraphExplorer, MCMCRiskModeling,
Microinsurance, ModelSecurityDashboard, MultiCurrencySupport,
NAICOMCompliance, NIIRACompulsoryInsurance, NMIDIntegration,
NigerianBankIntegrations, NotFound, Onboarding, OperationalReports,
P2PInsurance, PFAIntegration, PayPremium(dup), Payments(dup),
PerformanceMonitoringDashboard, PhotoReimbursement, PolicyApproval,
PolicyComparison, PolicyRenewalAutomation, PoolMembership,
PostgreSQLScaling, PremiumRateManagement, ProductBrowse,
ProductRecommendationQuiz, ReconciliationEngine, Reviews,
ReinsuranceManagement (see T-W8A-DECON-5 below — NOT template mockware: it
called its own server.cjs reinsurance SQL), RiskAssessment,
SMEBusiness, SmartClaimRouting, SystemSettings, TakafulProductsSuite,
TelcoCreditScoring, Telematics, TwoFactorAuth, USSDGateway,
UsageCoverActivation, UserManagement, VoiceAssistant, WellnessFeed.

## TICKETS for capabilities with NO real main-app equivalent (dated)

These existed only as template mockware in customer-portal-full (no real
backend in EITHER app). Not re-implemented in W8-A (out of scope); filed
so the capability intent is not lost:

- **T-W8A-DECON-1** (2026-12-01): parametric coverage triggers —
  customer-portal-full ParametricCoverage/ParametricInsurance pages had no
  real backend; main app HAS a real parametricMember router — covered, no
  ticket needed. (Verified during matrix build.)
- **T-W8A-DECON-2** (2026-12-01): telematics/driving-score pricing
  (DrivingScore, Telematics, UsageCoverActivation) — template-only; if
  product wants usage-based insurance, it needs a real telematics data
  source + actuarial pricing model first. No owner assigned.
- **T-W8A-DECON-3** (2026-12-01): USSD gateway (USSDGateway page) —
  template-only; a real USSD surface would need a telco aggregator
  integration. The WhatsApp channel (W8-A item 3) is the live low-tech
  channel. No owner assigned.
- **T-W8A-DECON-4** (2026-12-01): voice assistant claims (VoiceAssistant) —
  template-only. No owner assigned.
- **T-W8A-DECON-5** (2026-12-01, W8-A fix1/R3): REINSURANCE MANAGEMENT —
  customer-portal-full's `ReinsuranceManagement.tsx` was NOT template
  mockware: it called `trpc.reinsurance.*` against the tree's own
  `server.cjs` (real SQL over reinsurance financial transactions — the
  page calls `trpc.reinsurance.treaties/cessions/create`; server.cjs runs
  real SQL for reinsurance premium/recovery figures; flagged by the W8-A
  verifier, re-verified from the base tree in fix1). The main app has NO
  reinsurance router or
  /member|admin reinsurance surface, so this capability had exactly one
  real (legacy, self-contained) implementation which is removed with the
  tree. The capability INTENT is preserved here as a ticketed gap: a
  reinsurance management surface (treaty/facultative placement, cession
  tracking, reinsurer balances) needs a real main-app router + admin UI if
  the business requires it. No owner assigned; candidate for a future
  finance/ops wave.
