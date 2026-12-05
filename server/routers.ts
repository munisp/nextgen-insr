// SOC 2 CC6.1 COMPLIANCE NOTE:
// All tRPC procedures in this router use protectedProcedure (Keycloak JWT auth)
// or adminProcedure (admin-only). Financial mutations additionally use
// financialProcedure (Permify RBAC) from server/_core/permifyMiddleware.ts.
// Unauthenticated access to any procedure results in HTTP 401 UNAUTHORIZED.
import { jwtVerify } from "jose";

import { KC_SESSION_COOKIE } from "./_core/keycloakAuth";
// Sprint 98: Missing router imports
// Insurance policy purchase orders
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";
import { getJwtSecret } from "./lib/envValidation";
import { blacklistToken } from "./lib/redisClient";
import { hashSessionToken } from "./middleware/agentAuth";
import { accountOpeningRouter } from "./routers/accountOpening";
// Sprint 35: Final Production Features
// Sprint 36: White-Label Partner Platform + Production Hardening
// ── Sprint 37 Imports ──
// ── Sprint 39 Imports ──
// ── Sprint 40: Enterprise Scaling & Operational Excellence ──
// ── Sprint 41 Imports ──
// ── Sprint 38 Imports ──
// Sprint 42: Final Production Features
// F-08: tamper-evident audit chain verification/export + GDPR/NDPR dashboard
// Sprint 75: USSD Integration, Carrier Switching, Network Status Dashboard
// Sprint 76: Security, Resilience, Cost, Analytics, SLA, Receipts
// Sprint 78: Session Replay, Live Pricing, KYC, TX Monitor, Commission
// Sprint 79 — Real-time Billing Engine
// Sprint 80: Billing RBAC, Audit, Tenant Onboarding
// Sprint 96: POS Enhancement Routers
// Sprint 97: Frontend-Backend Gap Closure
import { activityAuditLogRouter } from "./routers/activityAuditLog";
import { actuarialEngineRouter } from "./routers/actuarialEngine";
import { actuarialMethodsRouter } from "./routers/actuarialMethods";
import { adminDashboardRouter } from "./routers/adminDashboard";
import { advancedAuditLogViewerRouter } from "./routers/advancedAuditLogViewer";
import { advancedBiReportingRouter } from "./routers/advancedBiReporting";
import { advancedLoadingStatesRouter } from "./routers/advancedLoadingStates";
import { advancedNotificationsRouter } from "./routers/advancedNotifications";
import { advancedRateLimiterRouter } from "./routers/advancedRateLimiter";
import { advancedSearchFilteringRouter } from "./routers/advancedSearchFiltering";
import { agentRouter } from "./routers/agent";
import { agentBankAccountsRouter } from "./routers/agentBankAccountsCrud";
import { agentBankingRouter } from "./routers/agentBanking";
import { agentBenchmarkingRouter } from "./routers/agentBenchmarking";
import { agentClusterAnalyticsRouter } from "./routers/agentClusterAnalytics";
import { agentCommissionCalcRouter } from "./routers/agentCommissionCalc";
import { agentCommissionsRouter } from "./routers/agentCommissions"; // 2026-12-02 W9-C lead merge
import { agentCommunicationHubRouter } from "./routers/agentCommunicationHub";
import { agentDeviceFingerprintRouter } from "./routers/agentDeviceFingerprint";
import { agentFloatForecastingRouter } from "./routers/agentFloatForecasting";
import { agentFloatInsuranceClaimsRouter } from "./routers/agentFloatInsuranceClaims";
import { agentFloatTransferRouter } from "./routers/agentFloatTransfer";
import { agentGamificationRouter } from "./routers/agentGamification";
import { agentHierarchyRouter } from "./routers/agentHierarchy";
import { agentHierarchyTerritoryRouter } from "./routers/agentHierarchyTerritory";
import { agentInventoryMgmtRouter } from "./routers/agentInventoryMgmt";
import { agentKycRouter } from "./routers/agentKyc";
import { agentKycDocVaultRouter } from "./routers/agentKycDocVault";
import { agentLoanAdvanceRouter } from "./routers/agentLoanAdvance";
import { agentLoanFacilityRouter } from "./routers/agentLoanFacility";
import { agentLoanOriginationRouter } from "./routers/agentLoanOrigination";
import { agentLoanOrigination2Router } from "./routers/agentLoanOrigination2";
import { agentManagementRouter } from "./routers/agentManagement";
import { agentMicroInsuranceRouter } from "./routers/agentMicroInsurance";
import { agentNetworkTopologyRouter } from "./routers/agentNetworkTopology";
import { agentOnboardingRouter } from "./routers/agentOnboarding";
import { agentOnboardingWizardRouter } from "./routers/agentOnboardingWizard";
import { agentOnboardingWorkflowRouter } from "./routers/agentOnboardingWorkflow";
import { agentPerformanceAnalyticsRouter } from "./routers/agentPerformanceAnalytics";
import { agentPerformanceIncentivesRouter } from "./routers/agentPerformanceIncentives";
import { agentPerformanceLeaderboardRouter } from "./routers/agentPerformanceLeaderboard";
import { agentPerformanceScorecardRouter } from "./routers/agentPerformanceScorecard";
import { agentPerformanceScoresRouter } from "./routers/agentPerformanceScoresCrud";
import { agentRevenueAttributionRouter } from "./routers/agentRevenueAttribution";
import { agentScorecardRouter } from "./routers/agentScorecard";
import { agentSuspensionLogRouter } from "./routers/agentSuspensionLogCrud";
import { agentSuspensionWorkflowRouter } from "./routers/agentSuspensionWorkflow";
import { agentTerritoryHeatmapRouter } from "./routers/agentTerritoryHeatmap";
import { agentTerritoryMgmtRouter } from "./routers/agentTerritoryMgmt";
import { agentTerritoryOptimizerRouter } from "./routers/agentTerritoryOptimizer";
import { agentTrainingRouter } from "./routers/agentTraining";
import { agentTrainingAcademyRouter } from "./routers/agentTrainingAcademy";
import { agentTrainingGamificationRouter } from "./routers/agentTrainingGamification";
import { agentTrainingPortalRouter } from "./routers/agentTrainingPortal";
import { aiCashFlowPredictorRouter } from "./routers/aiCashFlowPredictor";
import { aiChatSupportRouter } from "./routers/aiChatSupport";
import { aiMonitoringRouter } from "./routers/aiMonitoring";
import { alertNotificationsRouter } from "./routers/alertNotifications";
import { amlScreeningRouter } from "./routers/amlScreening";
import { analyticsRouter } from "./routers/analytics";
import { analyticsDashboardRouter } from "./routers/analyticsDashboard";
import { analyticsDashboardsRouter } from "./routers/analyticsDashboardsCrud";
import { analyticsQueryRouter } from "./routers/analyticsQuery";
import { announcementReactionsRouter } from "./routers/announcementReactions";
import { apacheAirflowRouter } from "./routers/apacheAirflow";
import { apacheNifiRouter } from "./routers/apacheNifi";
import { apiAnalyticsDashRouter } from "./routers/apiAnalyticsDash";
import { apiDocsRouter } from "./routers/apiDocs";
import { apiGatewayRouter } from "./routers/apiGateway";
import { apiKeyManagementRouter } from "./routers/apiKeyManagement";
import { apiRateLimiterDashRouter } from "./routers/apiRateLimiterDash";
import { apiVersioningRouter } from "./routers/apiVersioning";
import { archivalAdminRouter } from "./routers/archivalAdmin";
import { artRobustnessRouter } from "./routers/artRobustness";
import { auditComplianceRouter } from "./routers/auditCompliance";
import { auditExportRouter } from "./routers/auditExport";
import { auditLogRouter } from "./routers/auditLog";
import { auditTrailRouter } from "./routers/auditTrail";
import { auditTrailExportRouter } from "./routers/auditTrailExport";
import { autoComplianceWorkflowRouter } from "./routers/autoComplianceWorkflow";
import { automatedComplianceCheckerRouter } from "./routers/automatedComplianceChecker";
import { automatedSettlementSchedulerRouter } from "./routers/automatedSettlementScheduler";
import { automatedTestingFrameworkRouter } from "./routers/automatedTestingFramework";
import { autoReconciliationEngineRouter } from "./routers/autoReconciliationEngine";
import { backupDisasterRecoveryRouter } from "./routers/backupDisasterRecovery";
import { bankAccountManagementRouter } from "./routers/bankAccountManagement";
import { bankingWorkflowPatternsRouter } from "./routers/bankingWorkflowPatterns";
import { batchProcessingRouter } from "./routers/batchProcessing";
import { billingAuditRouter } from "./routers/billingAudit";
import { billingInvoiceRouter } from "./routers/billingInvoice";
import { billingLedgerRouter } from "./routers/billingLedger";
import { billingLifecycleRouter } from "./routers/billingLifecycle";
import { billingProductionRouter } from "./routers/billingProduction";
import { billingRbacRouter } from "./routers/billingRbac";
import { billingRevenuePeriodsRouter } from "./routers/billingRevenuePeriodsCrud";
import { biometricAuditDashboardRouter } from "./routers/biometricAuditDashboard";
import { biometricAuthRouter } from "./routers/biometricAuth";
import { biometricAuthGatewayRouter } from "./routers/biometricAuthGateway";
import { biReportDefinitionsRouter } from "./routers/biReportDefinitionsCrud";
import { blockchainAuditTrailRouter } from "./routers/blockchainAuditTrail";
import { broadcastAnnouncementsRouter } from "./routers/broadcastAnnouncements";
import { bulkDisbursementEngineRouter } from "./routers/bulkDisbursementEngine";
import { bulkOperationsRouter } from "./routers/bulkOperations";
import { bulkPaymentProcessorRouter } from "./routers/bulkPaymentProcessor";
import { bulkRoleImportRouter } from "./routers/bulkRoleImport";
import { bulkTransactionProcessingRouter } from "./routers/bulkTransactionProcessing";
import { bulkTransactionProcessorRouter } from "./routers/bulkTransactionProcessor";
import { businessRulesRouter } from "./routers/businessRules";
import { canaryReleaseManagerRouter } from "./routers/canaryReleaseManager";
import { capacityPlanningRouter } from "./routers/capacityPlanning";
import { cardBinLookupRouter } from "./routers/cardBinLookup";
import { cardRequestRouter } from "./routers/cardRequest";
import { carrierCostRouter } from "./routers/carrierCost";
import { carrierLivePricingRouter } from "./routers/carrierLivePricing";
import { carrierSlaRouter } from "./routers/carrierSla";
import { carrierSwitchingRouter } from "./routers/carrierSwitching";
import { cbnReportingRouter } from "./routers/cbnReporting";
import { cdnCacheManagerRouter } from "./routers/cdnCacheManager";
import { chaosEngineeringConsoleRouter } from "./routers/chaosEngineeringConsole";
import { chargebackManagementRouter } from "./routers/chargebackManagement";
import { chatRouter } from "./routers/chat";
import { cocoIndexPipelineRouter } from "./routers/cocoIndexPipeline";
import { commissionCalculatorRouter } from "./routers/commissionCalculator";
import { commissionCascadeHistoryRouter } from "./routers/commissionCascadeHistoryCrud";
import { commissionClawbackRouter } from "./routers/commissionClawback";
import { commissionEngineRouter } from "./routers/commissionEngine";
import { commissionPayoutsRouter } from "./routers/commissionPayouts";
import { complianceAutomationRouter } from "./routers/complianceAutomation";
import { complianceCertManagerRouter } from "./routers/complianceCertManager";
import { complianceChatbotRouter } from "./routers/complianceChatbot";
import { complianceFilingRouter } from "./routers/complianceFiling";
import { complianceReportingRouter } from "./routers/complianceReporting";
import { complianceTrainingTrackerRouter } from "./routers/complianceTrainingTracker";
import { configManagementRouter } from "./routers/configManagement";
import { connectionPoolMonitorRouter } from "./routers/connectionPoolMonitor";
import { cqrsEventStoreRouter } from "./routers/cqrsEventStore";
import { currencyHedgingRouter } from "./routers/currencyHedging";
import { customerRouter } from "./routers/customer";
import { customer360Router } from "./routers/customer360";
import { customer360ViewRouter } from "./routers/customer360View";
import { customerDatabaseRouter } from "./routers/customerDatabase";
import { customerDisputePortalRouter } from "./routers/customerDisputePortal";
import { customerFeedbackNpsRouter } from "./routers/customerFeedbackNps";
import { customerJourneyAnalyticsRouter } from "./routers/customerJourneyAnalytics";
import { customer_journey_eventsRouter } from "./routers/customerJourneyEventsCrud";
import { customerJourneyMapperRouter } from "./routers/customerJourneyMapper";
import { customerLoyaltyProgramRouter } from "./routers/customerLoyaltyProgram";
import { customerOnboardingPipelineRouter } from "./routers/customerOnboardingPipeline";
import { customerSegmentationEngineRouter } from "./routers/customerSegmentationEngine";
import { customerSurveysRouter } from "./routers/customerSurveys";
import { customerWalletSystemRouter } from "./routers/customerWalletSystem";
import { dailyPnlReportRouter } from "./routers/dailyPnlReport";
import { dashboardLayoutRouter } from "./routers/dashboardLayout";
import { databaseVisualizationRouter } from "./routers/databaseVisualization";
import { dataConsentRecordsRouter } from "./routers/dataConsentRecordsCrud";
import { dataExportRouter as dataExportRouterV2 } from "./routers/dataExport";
import { dataExportHubRouter } from "./routers/dataExportHub";
import { dataExportImportRouter } from "./routers/dataExportImport";
import { dataExportRouter as sprint27DataExportRouter } from "./routers/dataExportRouter";
import { dataQualityRouter } from "./routers/dataQuality";
import { dataRetentionPolicyRouter } from "./routers/dataRetentionPolicy";
import { dataThresholdAlertsRouter } from "./routers/dataThresholdAlerts";
import { dbSchemaMigrationManagerRouter } from "./routers/dbSchemaMigrationManager";
import { dbSchemaPushRouter } from "./routers/dbSchemaPush";
import { dbtIntegrationRouter } from "./routers/dbtIntegration";
import { decentralizedIdentityManagerRouter } from "./routers/decentralizedIdentityManager";
import { deepfaceRouter } from "./routers/deepface";
import { developerPortalRouter } from "./routers/developerPortal";
import { deviceFleetManagerRouter } from "./routers/deviceFleetManager";
import { digitalTwinSimulatorRouter } from "./routers/digitalTwinSimulator";
import { disputeAnalyticsRouter } from "./routers/disputeAnalytics";
import { disputeMediationAIRouter } from "./routers/disputeMediationAI";
import { disputeNotificationsRouter } from "./routers/disputeNotifications";
import { disputeRefundRouter } from "./routers/disputeRefund";
import { disputeResolutionRouter } from "./routers/disputeResolution";
import { disputesRouter } from "./routers/disputes";
import { disputeWorkflowEngineRouter } from "./routers/disputeWorkflowEngine";
import { distributedTracingDashRouter } from "./routers/distributedTracingDash";
import { documentManagementRouter } from "./routers/documentManagement";
import { dragDropReportBuilderRouter } from "./routers/dragDropReportBuilder";
import { dynamicFeeCalculatorRouter } from "./routers/dynamicFeeCalculator";
import { dynamicFeeEngineRouter } from "./routers/dynamicFeeEngine";
import { dynamicPricingEngineRouter } from "./routers/dynamicPricingEngine";
import { dynamicQrPaymentRouter } from "./routers/dynamicQrPayment";
import { e2eTestFrameworkRouter } from "./routers/e2eTestFramework";
import { emailDeliveryLogRouter } from "./routers/emailDeliveryLogCrud";
import { emailNotificationsRouter } from "./routers/emailNotifications";
// Q-wave Q1 (2026-09-25): embedded partner product factory + freemium ladder
// + scenario builder (migration 0086).
import { embeddedPartnerFactoryRouter } from "./routers/embeddedPartnerFactory";
import { encryptedFieldsRouter } from "./routers/encryptedFieldsCrud";
import { eodReconciliationRouter } from "./routers/eodReconciliation";
import { escalationChainsRouter } from "./routers/escalationChains";
import { eventDrivenArchRouter } from "./routers/eventDrivenArch";
import { executiveCommandCenterRouter } from "./routers/executiveCommandCenter";
import { exportRouter } from "./routers/export";
import { faceEnrollmentRouter } from "./routers/faceEnrollment";
import { falkordbGraphRouter } from "./routers/falkordbGraph";
import { featureFlagsRouter } from "./routers/featureFlags";
import { financialNlEngineRouter } from "./routers/financialNlEngine";
import { financialReconciliationDashRouter } from "./routers/financialReconciliationDash";
import { financialReportingSuiteRouter } from "./routers/financialReportingSuite";
import { firmwareOTARouter } from "./routers/firmwareOTA";
import { floatManagementRouter } from "./routers/floatManagement";
import { floatReconciliationRouter } from "./routers/floatReconciliation";
import { floatReconciliationsRouter } from "./routers/floatReconciliationsCrud";
import { fraudRouter } from "./routers/fraud";
import { fraudCaseManagementRouter } from "./routers/fraudCaseManagement";
import { fraudMlScoringEngineRouter } from "./routers/fraudMlScoringEngine";
import { fraudMlScoringEngineRouter as fraudMlScoringEngineRouterV2 } from "./routers/fraudMlScoringEngine";
import { fraudRealtimeVizRouter } from "./routers/fraudRealtimeViz";
import { fraudReportGeneratorRouter } from "./routers/fraudReportGenerator";
import { fxRatesRouter } from "./routers/fxRates";
import { gatewayHealthMonitorRouter } from "./routers/gatewayHealthMonitor";
import { gdprRouter } from "./routers/gdpr";
import { gdprDashboardRouter } from "./routers/gdprDashboard";
import { generalLedgerRouter } from "./routers/generalLedger";
import { geoFenceDedicatedRouter } from "./routers/geoFenceDedicated";
import { geoFencesRouter } from "./routers/geoFencesCrud";
import { geoFencingRouter } from "./routers/geoFencing";
import { geoFencingDedicatedRouter } from "./routers/geoFencingDedicated";
import { gl_accountsRouter } from "./routers/glAccountsCrud";
import { gl_journal_entriesRouter } from "./routers/glJournalEntriesCrud";
import { globalSearchRouter } from "./routers/globalSearch";
import { goServiceBridgeRouter } from "./routers/goServiceBridge";
import { graphqlFederationRouter } from "./routers/graphqlFederation";
import { graphqlSubscriptionGatewayRouter } from "./routers/graphqlSubscriptionGateway";
import { guideFeedbackRouter } from "./routers/guideFeedback";
import { healthCheckRouter } from "./routers/healthCheck";
import { helpDeskRouter } from "./routers/helpDesk";
import { incidentCommandCenterRouter } from "./routers/incidentCommandCenter";
import { incidentManagementRouter } from "./routers/incidentManagement";
import { incidentPlaybookRouter } from "./routers/incidentPlaybook";
import {
  telematicsRouter, cvClaimsRouter, fraudNetworkRouter, healthWearablesRouter,
  nhiaRouter, comparisonRouter, p2pPoolsRouter, voiceClaimsRouter,
  parametricRouter, groupInsuranceRouter, bancassuranceRouter, openInsuranceRouter,
  climateRiskRouter, renewalPredictionRouter, sloMonitorRouter, didIdentityRouter,
  usageCoverRouter,
} from "./routers/innovationRouters";
import { insuranceJourneyOrchestratorRouter } from "./routers/insuranceJourneyOrchestrator";
import { insuranceJourneyOrchestratorV2Router } from "./routers/insuranceJourneyOrchestratorV2";
// Q4 health & retention wave (2026-09-25)
import { careRetentionRouter } from "./routers/careRetention";
import { providerPortalRouter } from "./routers/providerPortal";
// ── KYC/KYB Enforcement & Compliance Services ──
// ── Insurance Domain Workflows (Sprint 98) ──
// ── Insurance KPI Dashboards (all 16 roles) ──
import { insuranceKpiDashboardRouter } from "./routers/insuranceKpiDashboard";
import { insurancePolicyQuoteManagerRouter } from "./routers/insurancePolicyQuoteManager";
import { insuranceProductCatalogRouter } from "./routers/insuranceProductCatalog";
import { insuranceProductsRouter } from "./routers/insuranceProducts";
import { insuranceWorkflowsRouter } from "./routers/insuranceWorkflows";
import { insureMarketRouter } from "./routers/insureMarket";
import { integrationMarketplaceRouter } from "./routers/integrationMarketplace";
import { intelligentRoutingEngineRouter } from "./routers/intelligentRoutingEngine";
import { inviteCodesRouter } from "./routers/inviteCodes";
import { j20SchedulerRouter } from "./routers/j20SchedulerRouter";
import { kafkaConsumerRouter } from "./routers/kafkaConsumer";
import { kybRouter } from "./routers/kyb";
import { kycRouter } from "./routers/kyc";
import { kycDocumentManagementRouter } from "./routers/kycDocumentManagement";
import { kycDocumentsRouter } from "./routers/kycDocumentsCrud";
import { kycEnforcementRouter } from "./routers/kycEnforcement";
import { lakehouseRouter } from "./routers/lakehouse";
import { lakehouseAiIntegrationRouter } from "./routers/lakehouseAiIntegration";
import { liveBillingDashboardRouter } from "./routers/liveBillingDashboard";
import { loadTestMetricsRouter } from "./routers/loadTestMetrics";
import { loyaltyRouter } from "./routers/loyalty";
import { managementRouter } from "./routers/management";
import { mccManagerRouter } from "./routers/mccManager";
import { mdmRouter } from "./routers/mdm";
import { merchantRouter } from "./routers/merchant";
import { merchantAcquirerGatewayRouter } from "./routers/merchantAcquirerGateway";
import { merchantAnalyticsDashRouter } from "./routers/merchantAnalyticsDash";
import { merchantKycOnboardingRouter } from "./routers/merchantKycOnboarding";
import { merchantOnboardingPortalRouter } from "./routers/merchantOnboardingPortal";
import { merchantPaymentsRouter } from "./routers/merchantPayments";
import { merchantPayoutSettlementRouter } from "./routers/merchantPayoutSettlement";
import { merchantRiskScoringRouter } from "./routers/merchantRiskScoring";
import { merchantSettlementDashboardRouter } from "./routers/merchantSettlementDashboard";
import { mfaManagerRouter } from "./routers/mfaManager";
import { middlewareServiceManagerRouter } from "./routers/middlewareServiceManager";
import { mlScoringServiceRouter } from "./routers/mlScoringService";
import { mobileApiLayerRouter } from "./routers/mobileApiLayer";
import { mobileMoneyRouter } from "./routers/mobileMoney";
import { mqttBridgeRouter } from "./routers/mqttBridge";
import { multiChannelNotificationHubRouter } from "./routers/multiChannelNotificationHub";
import { multiChannelPaymentOrchRouter } from "./routers/multiChannelPaymentOrch";
import { multiCurrencyRouter } from "./routers/multiCurrency";
import { multiCurrencyExchangeRouter } from "./routers/multiCurrencyExchange";
import { multiSimFailoverRouter } from "./routers/multiSimFailover";
import { multiTenancyRouter } from "./routers/multiTenancy";
import { multiTenantIsolationRouter } from "./routers/multiTenantIsolation";
import { naicomReportingRouter } from "./routers/naicomReporting";
import { networkQualityHeatmapRouter } from "./routers/networkQualityHeatmap";
import { networkResilienceRouter } from "./routers/networkResilience";
import { networkStatusDashboardRouter } from "./routers/networkStatusDashboard";
import { networkTelemetryRouter } from "./routers/networkTelemetry";
import { networkTrendsRouter } from "./routers/networkTrends";
import { nlAnalyticsQueryRouter } from "./routers/nlAnalyticsQuery";
import { nlFinancialQueryRouter } from "./routers/nlFinancialQuery";
import { notificationCenterRouter } from "./routers/notificationCenter";
import { notification_channelsRouter } from "./routers/notificationChannelsCrud";
import { notificationInboxRouter } from "./routers/notificationInbox";
import { notification_logsRouter } from "./routers/notificationLogsCrud";
import { notificationOrchestratorRouter } from "./routers/notificationOrchestrator";
import { observabilityAlertsRouter } from "./routers/observabilityAlertsCrud";
import { offlinePosModeRouter } from "./routers/offlinePosMode";
import { offlineQueueRouter } from "./routers/offlineQueue";
import { offlineSyncRouter } from "./routers/offlineSync";
import { ollamaLLMRouter } from "./routers/ollamaLLM";
import { openTelemetryRouter } from "./routers/openTelemetry";
import { operationalCommandBridgeRouter } from "./routers/operationalCommandBridge";
import { operationalRunbookRouter } from "./routers/operationalRunbook";
import { parametricEngineRouter } from "./routers/parametricEngine";
// Q-wave Q6 (2026-10-01, R2): member-scoped parametric views (read-only) and
// the member freemium ladder — PWA innovationApi bindings.
import { parametricMemberRouter } from "./routers/parametricMember";
import { freemiumTiersRouter } from "./routers/freemiumTiers";
// R3 batch 1 (2026-10-01, R3): member-scoped surfaces for previously orphaned
// domains. All caller-scoped (ctx.user.id); admin/agent originals untouched.
import { memberPoliciesRouter } from "./routers/memberPolicies";
import { memberTelematicsRouter } from "./routers/memberTelematics"; // 2026-12-02 W9-C lead merge
import { memberIdentityRouter } from "./routers/memberIdentity";
import { memberClaimsRouter } from "./routers/memberClaims";
import { memberHelpDeskRouter } from "./routers/memberHelpDesk";
import { memberLoyaltyRouter } from "./routers/memberLoyalty";
import { memberReferralsRouter } from "./routers/memberReferrals";
// R3 batch 2 (2026-10-01, R3-b2): savings/accounts, disputes, payments (read).
import { memberSavingsRouter } from "./routers/memberSavings";
import { memberDisputesRouter } from "./routers/memberDisputes";
import { memberPaymentsRouter } from "./routers/memberPayments";
// R3 batch 3 (2026-10-01, R3-b3): member payments-rails reads.
import { memberMobileMoneyRouter } from "./routers/memberMobileMoney";
// W11-B1a (2026-10-05): member payee directory (bill/airtime/momo).
import { memberPayeesRouter } from "./routers/memberPayees";
// W11-B2 (2026-10-24): UX instrumentation backbone (privacy-minimal).
import { memberUxEventsRouter } from "./routers/memberUxEvents";
// W11-B3a (2026-10-24): heuristic intelligence (read-only suggestions).
import { memberInsightsRouter } from "./routers/memberInsights";
// W11-B4a (2026-10-24): deterministic NL intent parser (parse-only,
// never executes funds) + caller-scoped payee enrichment.
import { memberIntentRouter } from "./routers/memberIntent";
// W11-B4c-1 (2026-10-25): OCR bill-scan intake (extract-only prefill
// proposal; never persists images, never moves funds).
import { memberFxRatesRouter } from "./routers/memberFxRates";
import { memberBeneficiariesRouter } from "./routers/memberBeneficiaries";
import { memberRenewalsRouter } from "./routers/memberRenewals";
import { memberEndorsementsRouter } from "./routers/memberEndorsements";
import { memberQuotesRouter } from "./routers/memberQuotes";
import { actuarialRatesAdminRouter } from "./routers/actuarialRatesAdmin";
import { actuaryRouter } from "./routers/actuary";
import { actuaryAdminRouter } from "./routers/actuaryAdmin";
// 2026-11-29 (C6 fix cycle 1, CI #367): side-effect import so the sprint66
// registration-completeness audit ("all router files in server/routers/ are
// imported in routers.ts" — string match on "./routers/actuaryRoleGuard")
// covers the guard module. actuaryRoleGuard.ts is a shared helper (exports
// actuaryProcedure/actuaryAdminProcedure used by actuary.ts/actuaryAdmin.ts),
// not a router — no symbols are re-exported here, so the honest import is a
// module-load side effect, NOT a registration. The audit is not weakened:
// every real router file is still imported by name and registered below.
import "./routers/actuaryRoleGuard";
import { memberOnboardingRouter } from "./routers/memberOnboarding";
import { memberFeedbackRouter } from "./routers/memberFeedback";
import { memberPhoneRouter } from "./routers/memberPhone";
import { partner360Router } from "./routers/partner360";
import { partnerOnboardingRouter } from "./routers/partnerOnboarding";
import { partnerRevenueSharingRouter } from "./routers/partnerRevenueSharing";
import { partnerSelfServiceRouter } from "./routers/partnerSelfService";
import { paymentDisputeArbitrationRouter } from "./routers/paymentDisputeArbitration";
import { paymentGatewayRouterRouter } from "./routers/paymentGatewayRouter";
import { paymentLinkGeneratorRouter } from "./routers/paymentLinkGenerator";
import { paymentNotificationSystemRouter } from "./routers/paymentNotificationSystem";
import { paymentReconciliationRouter } from "./routers/paymentReconciliation";
import { paymentTokenVaultRouter } from "./routers/paymentTokenVault";
import { pbacManagementRouter } from "./routers/pbacManagement";
import { pensionCollectionRouter } from "./routers/pensionCollection";
import { performanceProfilerRouter } from "./routers/performanceProfiler";
import { phoneOwnershipRouter } from "./routers/phoneOwnership";
import { pinResetRouter } from "./routers/pinReset";
import { pipelineMonitoringRouter } from "./routers/pipelineMonitoring";
import { platformABTestingRouter } from "./routers/platformABTesting";
import { platformCapacityPlannerRouter } from "./routers/platformCapacityPlanner";
import { platformChangelogRouter } from "./routers/platformChangelog";
import { platformConfigCenterRouter } from "./routers/platformConfigCenter";
import { platformCostAllocatorRouter } from "./routers/platformCostAllocator";
import { platformFeatureFlagsRouter } from "./routers/platformFeatureFlags";
import { platformHealthRouter } from "./routers/platformHealth";
import { platformHealthDashRouter } from "./routers/platformHealthDash";
import { platformHealthMonitorRouter } from "./routers/platformHealthMonitor";
import { platformHealthScorecardRouter } from "./routers/platformHealthScorecard";
import { platformMaturityScorecardRouter } from "./routers/platformMaturityScorecard";
import { platformMetricsExporterRouter } from "./routers/platformMetricsExporter";
import { platformMigrationToolkitRouter } from "./routers/platformMigrationToolkit";
import { platformProxyRouter } from "./routers/platformProxy";
import { platformRecommendationsRouter } from "./routers/platformRecommendations";
import { platformRevenueOptimizerRouter } from "./routers/platformRevenueOptimizer";
import { platformSlaMonitorRouter } from "./routers/platformSlaMonitor";
import { pnlReportRouter } from "./routers/pnlReport";
import { pnlReportsRouter } from "./routers/pnlReportsCrud";
import { posDisputeRouter } from "./routers/posDispute";
import { posServiceUpdateRouter } from "./routers/posServiceUpdate";
import { insuranceServiceFleetRouter } from "./routers/insuranceServiceFleet";
import { predictiveAgentChurnRouter } from "./routers/predictiveAgentChurn";
import { premiumTopUpRouter } from "./routers/premiumTopUp";
// ── C3 insureportal-merge ports (2026-11-28, merge plan §2.1; DECON scope ────
// ── correction 2026-11-28: crossBorderRemittance + ecommerce{Cart,Catalog, ────
// ── Orders} are DECON REMOVE-class and NOT ported; router count 11 → 7) ──────
import { nigeriaPaymentRailsRouter } from "./routers/nigeriaPaymentRails";
import { naicomComplianceRouter } from "./routers/naicomCompliance";
import { insuranceServiceFleetRouter as posTerminalFleetRouter } from "./routers/posTerminalFleet";
import { posServiceUpdateRouter as posFirmwareOTARouter } from "./routers/posFirmwareOTA";
import { insuranceCartRouter } from "./routers/insuranceCart";
import { insuranceCatalogRouter } from "./routers/insuranceCatalog";
import { policyOrdersRouter } from "./routers/policyOrders";
import { productionFeaturesRouter } from "./routers/productionFeatures";
import { promotionsRouter } from "./routers/promotions";
import { publishReadinessCheckerRouter } from "./routers/publishReadinessChecker";
import { pushNotificationsRouter } from "./routers/pushNotifications";
import { qdrantVectorSearchRouter } from "./routers/qdrantVectorSearch";
import { ransomwareAlertsRouter } from "./routers/ransomwareAlerts";
import { rateAlertsRouter } from "./routers/rateAlerts";
import { rateLimitEngineRouter } from "./routers/rateLimitEngine";
import { realtimeDashboardWidgetsRouter } from "./routers/realtimeDashboardWidgets";
import { realtimeNotificationsRouter } from "./routers/realtimeNotifications";
import { realtimePnlDashboardRouter } from "./routers/realtimePnlDashboard";
import { realtime_tx_alertsRouter } from "./routers/realtimeTxAlertsCrud";
import { realtimeTxMonitorRouter } from "./routers/realtimeTxMonitor";
import { realtimeWebSocketFeedsRouter } from "./routers/realtimeWebSocketFeeds";
import { receiptTemplatesRouter } from "./routers/receiptTemplates";
import { reconciliationEngineRouter } from "./routers/reconciliationEngine";
import { recurringPaymentsRouter } from "./routers/recurringPayments";
import { referralProgramRouter } from "./routers/referralProgram";
import { referralsRouter } from "./routers/referrals";
import { regulatoryComplianceRouter } from "./routers/regulatoryCompliance";
import { regulatoryComplianceChecksRouter } from "./routers/regulatoryComplianceChecks";
import { regulatoryFilingAutomationRouter } from "./routers/regulatoryFilingAutomation";
import { regulatoryReportGeneratorRouter } from "./routers/regulatoryReportGenerator";
import { regulatoryReportingEngineRouter } from "./routers/regulatoryReportingEngine";
import { regulatorySandboxRouter } from "./routers/regulatorySandbox";
import { regulatorySandboxTesterRouter } from "./routers/regulatorySandboxTester";
import { reportBuilderTemplatesRouter } from "./routers/reportBuilderTemplates";
import { reportSchedulerRouter } from "./routers/reportScheduler";
import { reportTemplateDesignerRouter } from "./routers/reportTemplateDesigner";
import { resilienceRouter } from "./routers/resilience";
import { resilienceHardeningRouter } from "./routers/resilienceHardening";
import { revenueAnalyticsRouter } from "./routers/revenueAnalytics";
import { revenueForecastingEngineRouter } from "./routers/revenueForecastingEngine";
import { revenueLeakageDetectorRouter } from "./routers/revenueLeakageDetector";
import { revenueReconciliationRouter } from "./routers/revenueReconciliation";
import { reversalApprovalRouter } from "./routers/reversalApproval";
import { runtimeConfigAdminRouter } from "./routers/runtimeConfigAdmin";
import { runtimeConfigAdminRouter as runtimeConfigAdminRouterV2 } from "./routers/runtimeConfigAdmin";
import { savingsProductsRouter } from "./routers/savingsProducts";
import { scheduledReportsRouter } from "./routers/scheduledReports";
import { securityAuditRouter } from "./routers/securityAudit";
import { securityHardeningRouter } from "./routers/securityHardening";
import { serviceMeshRouter } from "./routers/serviceMesh";
import { serviceNodeFleetRouter } from "./routers/serviceNodeFleet";
import { settlementRouter } from "./routers/settlement";
import { settlementBatchProcessorRouter } from "./routers/settlementBatchProcessor";
import { settlementNettingEngineRouter } from "./routers/settlementNettingEngine";
import { settlementReconciliationRouter } from "./routers/settlementReconciliation";
import { sharedLayoutsRouter } from "./routers/sharedLayouts";
import { simOrchestratorRouter } from "./routers/simOrchestrator";
import { skillCreatorIntegrationRouter } from "./routers/skillCreatorIntegration";
import { slaManagementRouter } from "./routers/slaManagement";
import { slaMonitoringRouter } from "./routers/slaMonitoring";
import { slaMonitoringDashRouter } from "./routers/slaMonitoringDash";
import { smsNotificationsRouter } from "./routers/smsNotifications";
import { smsReceiptRouter } from "./routers/smsReceipt";
import { splitPaymentsRouter } from "./routers/splitPayments";
import {
  notificationAnalyticsRouter,
  userQuietHoursRouter,
  notifTemplateRouter,
  bulkNotifRouter,
  retryQueueRouter,
  digestRouter,
  rateLimitDashboardRouter,
  sysConfigRouter,
  sessionMgmtRouter,
  dataExportRouter,
  changelogRouter,
  webhookRetryRouter,
  eventBusRouter,
  serviceHealthRouter,
  cacheRouter,
} from "./routers/sprint15Features";
import { sprint23Router } from "./routers/sprint23Router";
import { superAdminRouter } from "./routers/superAdmin";
import { supervisorRouter } from "./routers/supervisor";
import { systemConfigRouter } from "./routers/systemConfig";
import { systemConfigManagerRouter } from "./routers/systemConfigManager";
import { systemHealthDashboardRouter } from "./routers/systemHealthDashboard";
import { systemHealthMonitorRouter } from "./routers/systemHealthMonitor";
import { systemMigrationToolsRouter } from "./routers/systemMigrationTools";
import { temporalWorkflowsRouter } from "./routers/temporalWorkflows";
import { tenantAdminRouter } from "./routers/tenantAdmin";
import { tenantBillingOnboardingRouter } from "./routers/tenantBillingOnboarding";
import { tenantBrandingRouter } from "./routers/tenantBrandingCrud";
import { tenantFeatureToggleRouter } from "./routers/tenantFeatureToggle";
import { tenantFeeOverridesRouter } from "./routers/tenantFeeOverridesCrud";
import { terminalLeasingRouter } from "./routers/terminalLeasing";
import { tigerBeetleRouter } from "./routers/tigerBeetle";
import { trainingCertificationRouter } from "./routers/trainingCertification";
import { trainingCoursesRouter } from "./routers/trainingCoursesCrud";
import { trainingEnrollmentsRouter } from "./routers/trainingEnrollmentsCrud";
import { transactionCsvExportRouter } from "./routers/transactionCsvExport";
import { transactionDisputeResolutionRouter } from "./routers/transactionDisputeResolution";
import { transactionEnrichmentServiceRouter } from "./routers/transactionEnrichmentService";
import { transactionExportEngineRouter } from "./routers/transactionExportEngine";
import { transactionFeeCalcRouter } from "./routers/transactionFeeCalc";
import { transactionGraphAnalyzerRouter } from "./routers/transactionGraphAnalyzer";
import { transactionLimitsEngineRouter } from "./routers/transactionLimitsEngine";
import { transactionMapLoadingRouter } from "./routers/transactionMapLoading";
import { transactionMapVizRouter } from "./routers/transactionMapViz";
import { transactionMonitoringRouter } from "./routers/transactionMonitoring";
import { transactionReceiptGeneratorRouter } from "./routers/transactionReceiptGenerator";
import { transactionReconciliationRouter } from "./routers/transactionReconciliation";
import { transactionReversalManagerRouter } from "./routers/transactionReversalManager";
import { transactionReversalWorkflowRouter } from "./routers/transactionReversalWorkflow";
import { transactionsRouter } from "./routers/transactions";
import { transactionVelocityMonitorRouter } from "./routers/transactionVelocityMonitor";
import { txDisputeArbitrationRouter } from "./routers/txDisputeArbitration";
import { txMonitorRouter } from "./routers/txMonitor";
import { txVelocityMonitorRouter } from "./routers/txVelocityMonitor";
import { userNotifPreferencesRouter } from "./routers/userNotifPreferences";
import { ussdAnalyticsRouter } from "./routers/ussdAnalytics";
import { ussdGatewayRouter } from "./routers/ussdGateway";
import { ussdIntegrationRouter } from "./routers/ussdIntegration";
import { ussdLocalizationRouter } from "./routers/ussdLocalization";
// 2026-12-01 (W5-C, merge-lead registration per w5c-report §ROUTER REGISTRATION):
import { underwritingReferralsRouter } from "./routers/underwritingReferrals";
import { underwritingAdminRouter } from "./routers/underwritingAdmin";
import { ussdReceiptRouter } from "./routers/ussdReceipt";
import { ussdSessionReplayRouter } from "./routers/ussdSessionReplay";
import { vaultSecretsRouter } from "./routers/vaultSecrets";
import { voiceCommandPosRouter } from "./routers/voiceCommandPos";
import { webhookDeliverySystemRouter } from "./routers/webhookDeliverySystem";
import { webhookManagementRouter } from "./routers/webhookManagement";
import { webhookNotificationsRouter } from "./routers/webhookNotifications";
import { webhooksRouter } from "./routers/webhooks";
import { websocketServiceRouter } from "./routers/websocketService";
import { weeklyReportsRouter } from "./routers/weeklyReports";
import { whatsappChannelRouter } from "./routers/whatsappChannel";
import { whiteLabelApprovalRouter } from "./routers/whiteLabelApproval";
import { whiteLabelBrandingRouter } from "./routers/whiteLabelBranding";
import { whiteLabelOnboardingRouter } from "./routers/whiteLabelOnboarding";
// 2026-12-01 (W8-A): member quote->bind checkout + member channel
// (WhatsApp/USSD deep-link surface) routers. Lead-applied registration.
import { memberCheckoutRouter } from "./routers/memberCheckout";
import { memberChannelRouter } from "./routers/memberChannel";
// 2026-12-02 W15: claims AI wiring (photo attach + intake AI + STP).
import { memberClaimsAiRouter } from "./routers/memberClaimsAi";
// 2026-12-01 (W8-B): claims staff workbench + USSD channel routers.
// Lead-applied registration.
import { claimsStaffRouter } from "./routers/claimsStaff";
import { ussdChannelRouter } from "./routers/ussdChannel";
// 2026-12-01 (W9-B): ifrs17 (IFRS17 engine proxy) + reinsurance (treaty/cession CRUD, T-W8A-DECON-5)
import { ifrs17Router } from "./routers/ifrs17";
import { reinsuranceRouter } from "./routers/reinsurance";
// 2026-12-05 (W45b): community giveback pool summary.
import { communityGivebackRouter } from "./routers/communityGiveback";
// 2026-12-05 (W46): omnichannel support intake (WhatsApp/SMS/voice/webhooks).
import { supportIntakeRouter } from "./routers/supportIntake";
// 2026-12-02 (W10-B lead merge): partner network + partner API + medical exams
import { partnerNetworkRouter } from "./routers/partnerNetwork";
import { partnerApiRouter } from "./routers/partnerApi";
import { medicalExamsRouter } from "./routers/medicalExams";
import { mediaEvidenceRouter } from "./routers/mediaEvidence";
// 2026-12-02 (W10-C lead merge): digital-first self-service + expert routing
import { expertRoutingRouter } from "./routers/expertRouting";
// 2026-12-02 (W10-A lead merge): product rollout governance + cyber risk
import { productRolloutRouter } from "./routers/productRollout";
import { cyberRiskRouter } from "./routers/cyberRisk";
// 2026-12-02 (W11 lead merge): automatic premium payments (mandates + dunning)
import { memberAutopayRouter } from "./routers/memberAutopay";
// 2026-12-02 (W19): partner-networks expansion — bancassurance, fintech/wallets,
// verification hub (BVN/NIN/FRSC), telco billing, group schemes.
// 2026-12-02 W19-leg: aliased — main already registers a Q-wave
// bancassuranceRouter (innovationRouters) under `bancassurance`. W19's bank-
// partner router is distinct (bank mandates, bordereaux); registered as
// bancassurancePartner to avoid the collision.
import { bancassuranceRouter as bancassurancePartnerRouter } from "./routers/bancassurance";
import { fintechPartnerRouter } from "./routers/fintechPartner";
import { verificationHubRouter } from "./routers/verificationHub";
import { telcoBillingRouter } from "./routers/telcoBilling";
import { groupSchemesRouter } from "./routers/groupSchemes";
import { partnerNetworkW19Router } from "./routers/partnerNetwork.w19";
// 2026-12-02 (W16): public LLM advisor router
import { publicAdvisorRouter } from "./routers/publicAdvisor";
// 2026-12-02 W17-A: lakehouse admin router (additive)
import { lakehouseAdminRouter } from "./routers/lakehouseAdmin";
// 2026-12-02 W14: spec-alignment core — public dashboard, declinature, clause-14
import { publicDashboardRouter } from "./routers/publicDashboard";
import { declinatureRouter } from "./routers/declinature";
import { partnerStpRouter } from "./routers/partnerStp";
import { workflowAutomationRouter } from "./routers/workflowAutomation";
import { workflowEngineRouter } from "./routers/workflowEngine";
import { worldViewRouter } from "./routers/worldView";
import { stripeRouter } from "./stripe/stripeRouter";

export const appRouter = router({
  goServices: goServiceBridgeRouter,
  worldView: worldViewRouter,
  insureMarket: insureMarketRouter,
  // if you need to use socket.io, read and register route in server/_core/index.ts, all api should start with '/api/' so that the gateway can route correctly
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    // Keycloak logout is handled by GET /api/auth/logout (redirect to end-session).
    // This tRPC mutation clears the session cookie for API clients that cannot
    // follow redirects (e.g. mobile apps using the tRPC client directly).
    logout: publicProcedure.mutation(async ({ ctx }) => {
      // F6-1: revoke the session token server-side before clearing the cookie,
      // so a captured kc_session JWT dies at logout instead of at exp.
      const cookieHeader = ctx.req.headers.cookie ?? "";
      const match = cookieHeader.match(
        new RegExp(`${KC_SESSION_COOKIE}=([^;]+)`)
      );
      if (match?.[1]) {
        try {
          const secret = new TextEncoder().encode(getJwtSecret());
          const { payload } = await jwtVerify(match[1], secret);
          const exp =
            typeof payload.exp === "number"
              ? payload.exp
              : Math.floor(Date.now() / 1000);
          await blacklistToken(hashSessionToken(match[1]), exp);
        } catch {
          // Unverifiable token — already unusable, nothing to revoke.
        }
      }
      ctx.res.clearCookie(KC_SESSION_COOKIE, {
        path: "/",
        maxAge: -1,
        httpOnly: true,
        sameSite: "none",
        secure: true,
      });
      return { success: true } as const;
    }),
  }),

  // Sprint 86: Orphan table CRUD routers
  agentBankAccounts: agentBankAccountsRouter,
  agentPerformanceScores: agentPerformanceScoresRouter,
  agentSuspensionLog: agentSuspensionLogRouter,
  analyticsDashboards: analyticsDashboardsRouter,
  biReportDefinitions: biReportDefinitionsRouter,
  billingRevenuePeriods: billingRevenuePeriodsRouter,
  commissionCascadeHistory: commissionCascadeHistoryRouter,
  customer_journey_events: customer_journey_eventsRouter,
  dataConsentRecords: dataConsentRecordsRouter,
  emailDeliveryLog: emailDeliveryLogRouter,
  encryptedFields: encryptedFieldsRouter,
  floatReconciliations: floatReconciliationsRouter,
  geoFences: geoFencesRouter,
  geoFenceDedicated: geoFenceDedicatedRouter,
  gl_accounts: gl_accountsRouter,
  gl_journal_entries: gl_journal_entriesRouter,
  kycDocuments: kycDocumentsRouter,
  notification_channels: notification_channelsRouter,
  notification_logs: notification_logsRouter,
  observabilityAlerts: observabilityAlertsRouter,
  pnlReports: pnlReportsRouter,
  realtime_tx_alerts: realtime_tx_alertsRouter,
  tenantBranding: tenantBrandingRouter,
  tenantFeeOverrides: tenantFeeOverridesRouter,
  trainingCourses: trainingCoursesRouter,
  trainingEnrollments: trainingEnrollmentsRouter,
  // InsurePortal POS feature routers
  agent: agentRouter,
  transactions: transactionsRouter,
  fraud: fraudRouter,
  loyalty: loyaltyRouter,
  chat: chatRouter,
  auditLog: auditLogRouter,
  // F-08: admin-gated audit chain verify/export/retention
  auditCompliance: auditComplianceRouter,
  // F-11: admin-gated actuarial pricing engine v1 (advisory, read-only)
  actuarialEngine: actuarialEngineRouter,
  // W27: actuarial methods core — GLM pricing + IBNR engine (real, gRPC served)
  actuarialMethods: actuarialMethodsRouter,
  agentMgmt: agentManagementRouter,
  premiumTopUp: premiumTopUpRouter,
  // ── C3 insureportal-merge ports (merge plan §2.1/§1.3; DECON scope ──────────
  // ── correction 2026-11-28: crossBorderRemittance and the ecommerce* ─────────
  // ── namespaces are DECON REMOVE-class, not registered. The insurance* ──────
  // ── namespaces are KEEP-class and backed by fail-loud stubs — the real ──────
  // ── impls lived in the REMOVE-class ecommerce files (see the stubs). ────────
  nigeriaPaymentRails: nigeriaPaymentRailsRouter,
  naicomCompliance: naicomComplianceRouter,
  posTerminalFleet: posTerminalFleetRouter,
  posFirmwareOTA: posFirmwareOTARouter,
  insuranceCart: insuranceCartRouter,
  insuranceCatalog: insuranceCatalogRouter,
  policyOrders: policyOrdersRouter,
  smsReceipt: smsReceiptRouter,
  export: exportRouter,
  phoneOwnership: phoneOwnershipRouter,
  pinReset: pinResetRouter,
  settlement: settlementRouter,
  resilience: resilienceRouter,
  networkTelemetry: networkTelemetryRouter,
  mdm: mdmRouter,
  supervisor: supervisorRouter,
  disputes: disputesRouter,
  geofencing: geoFencingRouter,
  kyc: kycRouter,
  kyb: kybRouter,
  deepface: deepfaceRouter,
  // Back-office and multi-app routers
  management: managementRouter,
  agentBanking: agentBankingRouter,
  customer: customerRouter,
  superAdmin: superAdminRouter,
  // Platform microservice proxy (APISix gateway)
  platform: platformProxyRouter,
  // 2026-11-29 (DECON): erp router + ERPConfigTab + erpConfig/erpSyncLog
  // tables + erpRetryWorker removed — ERP sync is a non-insurance vertical
  // (decon-audit REMOVE class; user directive 2026-11-27).
  // Fluvio MQTT bridge configuration
  mqttBridge: mqttBridgeRouter,
  // Real-time analytics metrics
  analytics: analyticsRouter,
  // NDPR/GDPR data portability and erasure
  gdpr: gdprRouter,
  // GDPR/NDPR compliance dashboard + customer DSAR/erasure (was unmounted)
  gdprDashboard: gdprDashboardRouter,
  // P3-A: Merchant Portal
  merchant: merchantRouter,
  // P3-C: Developer Portal (API key management)
  devPortal: developerPortalRouter,
  // Admin-settable key-value configuration store
  systemConfig: systemConfigRouter,
  // SIM Orchestrator — intelligent multi-SIM network selection daemon
  simOrchestrator: simOrchestratorRouter,
  // VAPID Web Push Notifications
  push: pushNotificationsRouter,
  // CBN Regulatory Reporting (Monthly Activity, Quarterly Fraud, SAR)
  cbnReporting: cbnReportingRouter,
  // Insurance Business Rules Engine (CBN limits, KYC, fraud scoring, commissions, loyalty)
  businessRules: businessRulesRouter,
  // Data Lakehouse: snapshot management, Sedona spatial queries, DataFusion proxy, Gold-layer metrics
  lakehouse: lakehouseRouter,
  // Outbound webhook endpoint management + delivery history
  webhooks: webhooksRouter,
  // Commission payout lifecycle (request → approve → process → complete)
  commissionPayouts: commissionPayoutsRouter,
  // Agent referral program (generate code, use code, award bonus)
  referrals: referralsRouter,
  // Agent onboarding wizard (5-step: profile → kyc → float → terminal → training)
  agentOnboarding: agentOnboardingRouter,
  // Settlement reconciliation (match batches vs transactions, resolve discrepancies)
  settlementRecon: settlementReconciliationRouter,
  // TigerBeetle double-entry ledger: accounts, balances, transfers, sync status
  ledger: tigerBeetleRouter,
  // Kafka/Fluvio consumer group status, DLQ management
  kafka: kafkaConsumerRouter,
  // Temporal workflow management (start, signal, terminate, history)
  temporal: temporalWorkflowsRouter,
  // HashiCorp Vault secret rotation and lease management
  vault: vaultSecretsRouter,
  // Live FX exchange rates (ECB + Open Exchange Rates with 15-min cache)
  fxRates: fxRatesRouter,
  // Email notification management (SendGrid/SES dual-provider, preferences, delivery log)
  emailNotifications: emailNotificationsRouter,
  // Rate alert subscriptions (threshold monitoring, multi-channel notifications)
  rateAlerts: rateAlertsRouter,
  // SMS notification management (Twilio + Africa's Talking + Termii dual-provider)
  smsNotifications: smsNotificationsRouter,
  // Unified notification inbox (aggregates email, SMS, push, in-app)
  notificationInbox: notificationInboxRouter,
  // Webhook-triggered notification dispatcher
  webhookNotif: webhookNotificationsRouter,
  // Production features (pref matrix, batch ops, RBAC, versioning, rate limiting, health, etc.)
  production: productionFeaturesRouter,
  // Admin analytics dashboard (KPIs, charts, leaderboard, geographic distribution)
  analyticsDashboard: analyticsDashboardRouter,
  // Scheduled report generator (CRUD, templates, email delivery)
  scheduledReports: scheduledReportsRouter,
  // Dashboard layout customization (drag-and-drop, presets, persistence)
  dashboardLayout: dashboardLayoutRouter,
  // System-wide broadcast announcements (compose, schedule, pin, dismiss)
  broadcast: broadcastAnnouncementsRouter,
  // End-user custom notification preferences (per-category, per-channel)
  userNotifPrefs: userNotifPreferencesRouter,
  // Shared dashboard layouts (gallery, share, fork, import)
  sharedLayouts: sharedLayoutsRouter,
  // Report template designer (widget catalog, CRUD, grid layout)
  reportTemplate: reportTemplateDesignerRouter,
  // Data threshold alerts (metric monitoring, breach detection, multi-channel notification)
  thresholdAlerts: dataThresholdAlertsRouter,
  // Announcement reactions and feedback
  announcementReactions: announcementReactionsRouter,
  // Sprint 15: Escalation chain engine for unacknowledged alerts
  escalationChains: escalationChainsRouter,
  // Sprint 15: Notification delivery analytics and channel performance
  notifAnalytics: notificationAnalyticsRouter,
  // Sprint 15: User quiet hours configuration
  quietHours: userQuietHoursRouter,
  // Sprint 15: Notification template management CRUD
  notifTemplates: notifTemplateRouter,
  // Sprint 15: Bulk notification campaigns
  bulkNotif: bulkNotifRouter,
  // Sprint 15: Notification retry queue with exponential backoff
  retryQueue: retryQueueRouter,
  // Sprint 15: Notification digest aggregation
  digest: digestRouter,
  // Sprint 15: API rate limiting dashboard
  rateLimitDashboard: rateLimitDashboardRouter,
  // Sprint 15: System configuration and feature flags
  sysConfig: sysConfigRouter,
  // Sprint 15: User session management
  sessionMgmt: sessionMgmtRouter,
  // Sprint 15: Data export center
  dataExport: dataExportRouter,
  // Sprint 15: Platform changelog / release notes
  changelog: changelogRouter,
  // Sprint 15: Webhook retry mechanism
  webhookRetry: webhookRetryRouter,
  // Sprint 15: Event bus abstraction (Kafka/Redis)
  eventBus: eventBusRouter,
  // Sprint 15: Service health aggregator
  serviceHealth: serviceHealthRouter,
  // Sprint 15: Cache invalidation management
  cache: cacheRouter,
  // Sprint 16: Multi-Tenant White-Label Onboarding
  inviteCodes: inviteCodesRouter,
  partnerOnboarding: partnerOnboardingRouter,
  tenantAdmin: tenantAdminRouter,
  // Sprint 18: System Health Monitoring Dashboard
  healthMonitor: systemHealthMonitorRouter,
  weeklyReports: weeklyReportsRouter,
  // Sprint 23: Final Production Features (scheduled delivery, report comparison, thresholds, rate limits, webhook retry, agent performance, dispute auto-rules, KYC verification)
  sprint23: sprint23Router,
  // Sprint 24: AI-powered chat support widget
  aiChat: aiChatSupportRouter,
  // Sprint 24: Stripe payment integration
  stripe: stripeRouter,
  guideFeedback: guideFeedbackRouter,
  // Sprint 27: Enhanced data export with audit trail
  sprint27Export: sprint27DataExportRouter,
  // Sprint 28: Nigerian Insurance Services
  ussdGateway: ussdGatewayRouter,
  mobileMoney: mobileMoneyRouter,
  agentHierarchy: agentHierarchyRouter,
  commissionEngine: commissionEngineRouter,
  bulkOps: bulkOperationsRouter,
  biometricAuth: biometricAuthRouter,
  offlineSync: offlineSyncRouter,
  whatsappChannel: whatsappChannelRouter,
  merchantPayments: merchantPaymentsRouter,
  insuranceProducts: insuranceProductsRouter,
  insuranceWorkflows: insuranceWorkflowsRouter,
  savingsProducts: savingsProductsRouter,
  referralProgramDedicated: referralProgramRouter,
  cardRequest: cardRequestRouter,
  accountOpening: accountOpeningRouter,
  pensionCollection: pensionCollectionRouter,
  // Sprint 29: AI/ML/DL/GNN/LLM Production Integration
  qdrantVectorSearch: qdrantVectorSearchRouter,
  falkordbGraph: falkordbGraphRouter,
  cocoIndexPipeline: cocoIndexPipelineRouter,
  ollamaLLM: ollamaLLMRouter,
  artRobustness: artRobustnessRouter,
  // Sprint 29: Lakehouse ↔ AI/ML unified integration (feature store, model registry, batch inference, data lineage)
  lakehouseAi: lakehouseAiIntegrationRouter,
  // Sprint 29: ML Scoring Service (ensemble: XGBoost + Autoencoder + GNN + LLM explanation)
  mlScoring: mlScoringServiceRouter,
  // Sprint 30: AI/ML Follow-ups
  aiMonitoring: aiMonitoringRouter,
  fraudReport: fraudReportGeneratorRouter,
  complianceChatbot: complianceChatbotRouter,
  apacheNifi: apacheNifiRouter,
  dbtIntegration: dbtIntegrationRouter,
  apacheAirflow: apacheAirflowRouter,
  websocketService: websocketServiceRouter,
  reportScheduler: reportSchedulerRouter,
  eventDrivenArch: eventDrivenArchRouter,
  advancedNotifications: advancedNotificationsRouter,
  securityHardening: securityHardeningRouter,
  // Sprint 32: Production Readiness
  fraudRealtimeViz: fraudRealtimeVizRouter,
  pipelineMonitoring: pipelineMonitoringRouter,
  apiGateway: apiGatewayRouter,
  auditTrail: auditTrailRouter,
  backupDr: backupDisasterRecoveryRouter,
  performanceProfiler: performanceProfilerRouter,
  multiTenancy: multiTenancyRouter,
  webhookMgmt: webhookManagementRouter,
  dataExportImport: dataExportImportRouter,
  slaManagement: slaManagementRouter,
  capacityPlanning: capacityPlanningRouter,
  incidentManagement: incidentManagementRouter,
  featureFlags: featureFlagsRouter,
  // Sprint 33 — Final Production
  openTelemetry: openTelemetryRouter,
  advancedBiReporting: advancedBiReportingRouter,
  workflowAutomation: workflowAutomationRouter,
  notificationCenter: notificationCenterRouter,
  helpDesk: helpDeskRouter,
  dataQuality: dataQualityRouter,
  configManagement: configManagementRouter,
  serviceMesh: serviceMeshRouter,
  complianceAutomation: complianceAutomationRouter,
  customer360: customer360Router,
  realtimeNotifications: realtimeNotificationsRouter,
  dragDropReportBuilder: dragDropReportBuilderRouter,
  graphqlFederation: graphqlFederationRouter,
  apiVersioning: apiVersioningRouter,
  advancedRateLimiter: advancedRateLimiterRouter,
  realtimeDashboardWidgets: realtimeDashboardWidgetsRouter,
  agentScorecard: agentScorecardRouter,
  disputeResolution: disputeResolutionRouter,
  regulatorySandbox: regulatorySandboxRouter,
  multiCurrency: multiCurrencyRouter,
  documentManagement: documentManagementRouter,
  agentTraining: agentTrainingRouter,
  revenueAnalytics: revenueAnalyticsRouter,
  platformHealth: platformHealthRouter,
  batchProcessing: batchProcessingRouter,
  integrationMarketplace: integrationMarketplaceRouter,
  mobileApiLayer: mobileApiLayerRouter,
  automatedTestingFramework: automatedTestingFrameworkRouter,
  // Sprint 35: Final Production Features
  transactionMapViz: transactionMapVizRouter,
  reportBuilderTemplates: reportBuilderTemplatesRouter,
  nlAnalyticsQuery: nlAnalyticsQueryRouter,
  bankingWorkflowPatterns: bankingWorkflowPatternsRouter,
  agentOnboardingWizard: agentOnboardingWizardRouter,
  transactionReconciliation: transactionReconciliationRouter,
  chargebackManagement: chargebackManagementRouter,
  regulatoryReportingEngine: regulatoryReportingEngineRouter,
  agentTerritoryMgmt: agentTerritoryMgmtRouter,
  dynamicPricingEngine: dynamicPricingEngineRouter,
  customerLoyaltyProgram: customerLoyaltyProgramRouter,
  fraudCaseManagement: fraudCaseManagementRouter,
  serviceNodeFleet: serviceNodeFleetRouter,
  financialReconciliationDash: financialReconciliationDashRouter,
  apiAnalyticsDash: apiAnalyticsDashRouter,
  agentCommunicationHub: agentCommunicationHubRouter,
  txDisputeArbitration: txDisputeArbitrationRouter,
  complianceTrainingTracker: complianceTrainingTrackerRouter,
  systemMigrationTools: systemMigrationToolsRouter,
  advancedAuditLogViewer: advancedAuditLogViewerRouter,

  // Sprint 36: White-Label Partner Platform + Production Hardening
  transactionCsvExport: transactionCsvExportRouter,
  transactionMapLoading: transactionMapLoadingRouter,
  nlFinancialQuery: nlFinancialQueryRouter,
  whiteLabelOnboarding: whiteLabelOnboardingRouter,
  whiteLabelBranding: whiteLabelBrandingRouter,
  whiteLabelApproval: whiteLabelApprovalRouter,
  partnerSelfService: partnerSelfServiceRouter,
  transactionExportEngine: transactionExportEngineRouter,
  advancedLoadingStates: advancedLoadingStatesRouter,
  financialNlEngine: financialNlEngineRouter,
  partnerRevenueSharing: partnerRevenueSharingRouter,
  agentGamification: agentGamificationRouter,
  bulkTransactionProcessing: bulkTransactionProcessingRouter,
  customer360View: customer360ViewRouter,
  platformFeatureFlags: platformFeatureFlagsRouter,
  slaMonitoringDash: slaMonitoringDashRouter,
  dataRetentionPolicy: dataRetentionPolicyRouter,
  platformChangelog: platformChangelogRouter,
  advancedSearchFiltering: advancedSearchFilteringRouter,
  // ── Sprint 37 ──
  e2eTestFramework: e2eTestFrameworkRouter,
  dbSchemaPush: dbSchemaPushRouter,
  agentCommissionCalc: agentCommissionCalcRouter,
  agentCommissions: agentCommissionsRouter, // 2026-12-02 W9-C lead merge
  mccManager: mccManagerRouter,
  settlementBatchProcessor: settlementBatchProcessorRouter,
  cardBinLookup: cardBinLookupRouter,
  transactionVelocityMonitor: transactionVelocityMonitorRouter,
  merchantRiskScoring: merchantRiskScoringRouter,
  paymentGatewayRouter: paymentGatewayRouterRouter,
  agentFloatForecasting: agentFloatForecastingRouter,
  multiTenantIsolation: multiTenantIsolationRouter,
  platformHealthDash: platformHealthDashRouter,
  automatedComplianceChecker: automatedComplianceCheckerRouter,
  transactionFeeCalc: transactionFeeCalcRouter,
  agentNetworkTopology: agentNetworkTopologyRouter,
  customerDisputePortal: customerDisputePortalRouter,
  revenueLeakageDetector: revenueLeakageDetectorRouter,
  apiRateLimiterDash: apiRateLimiterDashRouter,
  operationalRunbook: operationalRunbookRouter,
  platformMetricsExporter: platformMetricsExporterRouter,
  // ── Sprint 38 ──
  realtimeWebSocketFeeds: realtimeWebSocketFeedsRouter,
  merchantOnboardingPortal: merchantOnboardingPortalRouter,
  paymentLinkGenerator: paymentLinkGeneratorRouter,
  disputeMediationAI: disputeMediationAIRouter,
  agentPerformanceLeaderboard: agentPerformanceLeaderboardRouter,
  automatedSettlementScheduler: automatedSettlementSchedulerRouter,
  customerWalletSystem: customerWalletSystemRouter,
  merchantAnalyticsDash: merchantAnalyticsDashRouter,
  posServiceUpdate: posServiceUpdateRouter,
  firmwareOTA: firmwareOTARouter,
  transactionReceiptGenerator: transactionReceiptGeneratorRouter,
  agentLoanAdvance: agentLoanAdvanceRouter,
  multiChannelPaymentOrch: multiChannelPaymentOrchRouter,
  regulatoryFilingAutomation: regulatoryFilingAutomationRouter,
  customerSegmentationEngine: customerSegmentationEngineRouter,
  incidentCommandCenter: incidentCommandCenterRouter,
  platformABTesting: platformABTestingRouter,
  transactionEnrichmentService: transactionEnrichmentServiceRouter,
  agentInventoryMgmt: agentInventoryMgmtRouter,
  revenueForecastingEngine: revenueForecastingEngineRouter,
  platformRecommendations: platformRecommendationsRouter,
  // ── Sprint 39 ──
  publishReadinessChecker: publishReadinessCheckerRouter,
  dbSchemaMigrationManager: dbSchemaMigrationManagerRouter,
  graphqlSubscriptionGateway: graphqlSubscriptionGatewayRouter,
  offlinePosMode: offlinePosModeRouter,
  biometricAuthGateway: biometricAuthGatewayRouter,
  aiCashFlowPredictor: aiCashFlowPredictorRouter,
  blockchainAuditTrail: blockchainAuditTrailRouter,
  voiceCommandPos: voiceCommandPosRouter,
  distributedTracingDash: distributedTracingDashRouter,
  canaryReleaseManager: canaryReleaseManagerRouter,
  chaosEngineeringConsole: chaosEngineeringConsoleRouter,
  connectionPoolMonitor: connectionPoolMonitorRouter,
  cdnCacheManager: cdnCacheManagerRouter,
  cqrsEventStore: cqrsEventStoreRouter,
  digitalTwinSimulator: digitalTwinSimulatorRouter,
  decentralizedIdentityManager: decentralizedIdentityManagerRouter,
  platformMaturityScorecard: platformMaturityScorecardRouter,
  // ── Sprint 40 ──
  predictiveAgentChurn: predictiveAgentChurnRouter,
  currencyHedging: currencyHedgingRouter,
  agentClusterAnalytics: agentClusterAnalyticsRouter,
  autoComplianceWorkflow: autoComplianceWorkflowRouter,
  paymentTokenVault: paymentTokenVaultRouter,
  dynamicQrPayment: dynamicQrPaymentRouter,
  agentRevenueAttribution: agentRevenueAttributionRouter,
  platformCostAllocator: platformCostAllocatorRouter,
  intelligentRoutingEngine: intelligentRoutingEngineRouter,
  regulatorySandboxTester: regulatorySandboxTesterRouter,
  agentDeviceFingerprint: agentDeviceFingerprintRouter,
  settlementNettingEngine: settlementNettingEngineRouter,
  platformCapacityPlanner: platformCapacityPlannerRouter,
  merchantAcquirerGateway: merchantAcquirerGatewayRouter,
  agentMicroInsurance: agentMicroInsuranceRouter,
  transactionGraphAnalyzer: transactionGraphAnalyzerRouter,
  platformRevenueOptimizer: platformRevenueOptimizerRouter,
  operationalCommandBridge: operationalCommandBridgeRouter,
  // Sprint 41
  agentKycDocVault: agentKycDocVaultRouter,
  realtimePnlDashboard: realtimePnlDashboardRouter,
  autoReconciliationEngine: autoReconciliationEngineRouter,
  agentTerritoryOptimizer: agentTerritoryOptimizerRouter,
  paymentDisputeArbitration: paymentDisputeArbitrationRouter,
  regulatoryReportGenerator: regulatoryReportGeneratorRouter,
  agentTrainingAcademy: agentTrainingAcademyRouter,
  dynamicFeeCalculator: dynamicFeeCalculatorRouter,
  customerOnboardingPipeline: customerOnboardingPipelineRouter,
  merchantSettlementDashboard: merchantSettlementDashboardRouter,
  agentFloatInsuranceClaims: agentFloatInsuranceClaimsRouter,
  platformSlaMonitor: platformSlaMonitorRouter,
  bulkDisbursementEngine: bulkDisbursementEngineRouter,
  transactionReversalManager: transactionReversalManagerRouter,
  agentLoanOrigination: agentLoanOriginationRouter,
  multiChannelNotificationHub: multiChannelNotificationHubRouter,
  platformMigrationToolkit: platformMigrationToolkitRouter,
  agentPerformanceIncentives: agentPerformanceIncentivesRouter,
  executiveCommandCenter: executiveCommandCenterRouter,
  // Dispute & Refund System
  disputeRefund: disputeRefundRouter,
  // Sprint 42: Final Production Features
  disputeNotifications: disputeNotificationsRouter,
  disputeAnalytics: disputeAnalyticsRouter,
  agentBenchmarking: agentBenchmarkingRouter,
  txVelocityMonitor: txVelocityMonitorRouter,
  customerSurveys: customerSurveysRouter,
  agentTerritoryHeatmap: agentTerritoryHeatmapRouter,
  gatewayHealthMonitor: gatewayHealthMonitorRouter,
  agentLoanOrigination2: agentLoanOrigination2Router,
  mfaManager: mfaManagerRouter,
  incidentPlaybook: incidentPlaybookRouter,
  deviceFleetManager: deviceFleetManagerRouter,
  customerJourneyMapper: customerJourneyMapperRouter,
  complianceCertManager: complianceCertManagerRouter,
  platformHealthScorecard: platformHealthScorecardRouter,
  trainingCertification: trainingCertificationRouter,
  bulkTransactionProcessor: bulkTransactionProcessorRouter,
  systemConfigManager: systemConfigManagerRouter,
  // Sprint 46: Production Features
  paymentNotificationSystem: paymentNotificationSystemRouter,
  databaseVisualization: databaseVisualizationRouter,
  middlewareServiceManager: middlewareServiceManagerRouter,
  skillCreatorIntegration: skillCreatorIntegrationRouter,
  paymentReconciliation: paymentReconciliationRouter,
  agentPerformanceAnalytics: agentPerformanceAnalyticsRouter,
  complianceReporting: complianceReportingRouter,
  customerFeedbackNps: customerFeedbackNpsRouter,
  multiCurrencyExchange: multiCurrencyExchangeRouter,
  agentTrainingPortal: agentTrainingPortalRouter,
  disputeWorkflowEngine: disputeWorkflowEngineRouter,
  platformHealthMonitor: platformHealthMonitorRouter,
  bulkPaymentProcessor: bulkPaymentProcessorRouter,
  agentHierarchyTerritory: agentHierarchyTerritoryRouter,
  financialReportingSuite: financialReportingSuiteRouter,
  apiKeyManagement: apiKeyManagementRouter,
  webhookDeliverySystem: webhookDeliverySystemRouter,
  platformConfigCenter: platformConfigCenterRouter,
  bankAccountManagement: bankAccountManagementRouter,
  kycDocumentManagement: kycDocumentManagementRouter,
  floatReconciliation: floatReconciliationRouter,
  agentPerformanceScorecard: agentPerformanceScorecardRouter,
  customerDatabase: customerDatabaseRouter,
  reversalApproval: reversalApprovalRouter,
  commissionClawback: commissionClawbackRouter,
  pnlReport: pnlReportRouter,
  transactionLimitsEngine: transactionLimitsEngineRouter,
  regulatoryCompliance: regulatoryComplianceRouter,
  systemHealthDashboard: systemHealthDashboardRouter,
  agentSuspensionWorkflow: agentSuspensionWorkflowRouter,
  auditExport: auditExportRouter,
  // Sprint 50 Production Features
  realtimeTxMonitor: realtimeTxMonitorRouter,
  fraudMlScoring: fraudMlScoringEngineRouter,
  notificationOrchestrator: notificationOrchestratorRouter,
  agentLoanFacility: agentLoanFacilityRouter,
  dynamicFeeEngine: dynamicFeeEngineRouter,
  merchantKycOnboarding: merchantKycOnboardingRouter,
  merchantPayoutSettlement: merchantPayoutSettlementRouter,
  complianceFiling: complianceFilingRouter,
  tenantFeatureToggle: tenantFeatureToggleRouter,
  reconciliationEngine: reconciliationEngineRouter,
  customerJourneyAnalytics: customerJourneyAnalyticsRouter,
  rateLimitEngine: rateLimitEngineRouter,
  workflowEngine: workflowEngineRouter,
  generalLedger: generalLedgerRouter,
  slaMonitoringProd: slaMonitoringRouter,
  dataExportHub: dataExportHubRouter,
  // P1-3: Runtime-configurable batch/concurrency parameters
  runtimeConfig: runtimeConfigAdminRouter,
  // S58: Archival admin + Load test metrics
  archivalAdmin: archivalAdminRouter,
  loadTestMetrics: loadTestMetricsRouter,
  // Sprint 66: Global Search (was orphaned, now wired)
  globalSearch: globalSearchRouter,
  healthCheck: healthCheckRouter,
  apiDocs: apiDocsRouter,
  dataExportV2: dataExportRouterV2,
  // Sprint 75: USSD Integration, Carrier Switching, Network Status Dashboard
  ussdIntegration: ussdIntegrationRouter,
  carrierSwitching: carrierSwitchingRouter,
  networkStatusDashboard: networkStatusDashboardRouter,
  // Sprint 76: Security, Resilience, Cost, Analytics, SLA, Receipts
  securityAudit: securityAuditRouter,
  carrierCost: carrierCostRouter,
  ussdReceipt: ussdReceiptRouter,
  networkResilience: networkResilienceRouter,
  ussdAnalytics: ussdAnalyticsRouter,
  carrierSla: carrierSlaRouter,
  // Sprint 78: Session Replay, Live Pricing, KYC, TX Monitor, Commission
  ussdSessionReplay: ussdSessionReplayRouter,
  carrierLivePricing: carrierLivePricingRouter,
  agentKyc: agentKycRouter,
  txMonitor: txMonitorRouter,
  commissionCalculator: commissionCalculatorRouter,
  // Sprint 79 — Real-time Billing Engine
  billingLedger: billingLedgerRouter,
  revenueReconciliation: revenueReconciliationRouter,
  liveBillingDashboard: liveBillingDashboardRouter,
  // Sprint 80: Billing RBAC, Audit, Tenant Onboarding
  billingRbac: billingRbacRouter,
  billingAudit: billingAuditRouter,
  tenantBillingOnboarding: tenantBillingOnboardingRouter,
  // Sprint 81: Invoice, Lifecycle, Resilience
  billingInvoice: billingInvoiceRouter,
  billingLifecycle: billingLifecycleRouter,
  resilienceHardening: resilienceHardeningRouter,
  // Sprint 83: Production billing features (20 procedures)
  billingProduction: billingProductionRouter,
  // Sprint 89: Admin Dashboard & Analytics
  adminDashboard: adminDashboardRouter,
  analyticsQuery: analyticsQueryRouter,
  // Sprint 91: Face Enrollment & Biometric Audit
  faceEnrollment: faceEnrollmentRouter,
  biometricAuditDashboard: biometricAuditDashboardRouter,
  geoFencing: geoFencingRouter,
  geoFencingDedicated: geoFencingDedicatedRouter,
  // Sprint 92: Offline Queue, Ransomware Alerts, PBAC Management
  offlineQueue: offlineQueueRouter,
  ransomwareAlerts: ransomwareAlertsRouter,
  pbacManagement: pbacManagementRouter,
  // Sprint 93: Alert Notifications, Network Quality Heatmap
  alertNotifications: alertNotificationsRouter,
  networkQualityHeatmap: networkQualityHeatmapRouter,
  bulkRoleImport: bulkRoleImportRouter,
  networkTrends: networkTrendsRouter,
  // Sprint 96: POS Enhancement Routers
  eodReconciliation: eodReconciliationRouter,
  multiSimFailover: multiSimFailoverRouter,
  agentFloatTransfer: agentFloatTransferRouter,
  splitPayments: splitPaymentsRouter,
  recurringPayments: recurringPaymentsRouter,
  posDispute: posDisputeRouter,
  agentTrainingGamification: agentTrainingGamificationRouter,
  // Sprint 97: Frontend-Backend Gap Closure
  activityAuditLog: activityAuditLogRouter,
  agentOnboardingWorkflow: agentOnboardingWorkflowRouter,
  auditTrailExport: auditTrailExportRouter,
  backupDisasterRecovery: backupDisasterRecoveryRouter, // re-uses import from line 136
  dailyPnlReport: dailyPnlReportRouter,
  floatManagement: floatManagementRouter,
  fraudMlScoringEngine: fraudMlScoringEngineRouterV2,
  regulatoryComplianceChecks: regulatoryComplianceChecksRouter,
  runtimeConfigAdmin: runtimeConfigAdminRouterV2,
  transactionDisputeResolution: transactionDisputeResolutionRouter,
  transactionMonitoring: transactionMonitoringRouter,
  transactionReversalWorkflow: transactionReversalWorkflowRouter,
  ussdLocalization: ussdLocalizationRouter,
  webhookManagement: webhookManagementRouter, // re-uses import from line 139
  amlScreening: amlScreeningRouter,
  naicomReporting: naicomReportingRouter,
  receiptTemplates: receiptTemplatesRouter,
  // E-commerce & Supply Chain
  promotions: promotionsRouter,
  // KYC/KYB Enforcement & Compliance
  kycEnforcement: kycEnforcementRouter,
  // Insurance KPI Dashboards — all 16 roles
  insuranceKpiDashboard: insuranceKpiDashboardRouter,
  // 2026-11-29 (DECON): remittance + crossBorderRemittanceHub removed —
  // non-insurance remittance vertical (decon-audit REMOVE class).
  // Terminal Fleet (Sprint 98 gap closure)
  insuranceServiceFleet: insuranceServiceFleetRouter,
  terminalLeasing: terminalLeasingRouter,
  insurancePolicyQuoteManager: insurancePolicyQuoteManagerRouter,
  insuranceProductCatalog: insuranceProductCatalogRouter,
  insuranceJourneyOrchestrator: insuranceJourneyOrchestratorRouter,
  journeyOrchestratorV2: insuranceJourneyOrchestratorV2Router,
  j20Scheduler: j20SchedulerRouter,
  telematics: telematicsRouter,
  usageCover: usageCoverRouter,
  // 2026-12-01 (W5-C): underwriting referrals + admin (decide/authority/packs/cession)
  underwritingReferrals: underwritingReferralsRouter,
  underwritingAdmin: underwritingAdminRouter,
  cvClaims: cvClaimsRouter,
  // 2026-12-01 (W9-B): ifrs17 runs/curves/cohorts proxy + reinsurance treaty/cession CRUD (exact-kobo).
  ifrs17: ifrs17Router,
  reinsurance: reinsuranceRouter,
  fraudNetwork: fraudNetworkRouter,
  healthWearables: healthWearablesRouter,
  nhia: nhiaRouter,
  comparison: comparisonRouter,
  p2pPools: p2pPoolsRouter,
  voiceClaims: voiceClaimsRouter,
  parametric: parametricRouter,
  // Q-wave Q2 (2026-09-25): parametric trigger engine + STP expansion
  // (migration 0087). Router count 467 → 468 (sprint95 gate updated).
  parametricEngine: parametricEngineRouter,
  groupInsurance: groupInsuranceRouter,
  bancassurance: bancassuranceRouter,
  embeddedFactory: embeddedPartnerFactoryRouter,
  openInsurance: openInsuranceRouter,
  climateRisk: climateRiskRouter,
  renewalPrediction: renewalPredictionRouter,
  sloMonitor: sloMonitorRouter,
  didIdentity: didIdentityRouter,
  // Q4 health & retention wave (2026-09-25): care-app retention (Alan) +
  // claims CX / provider portal (Curacel) — migration 0089.
  careRetention: careRetentionRouter,
  providerPortal: providerPortalRouter,
  // Q-wave Q6 (2026-10-01, R2): PWA member surfaces. parametricMember is
  // READ-ONLY (the admin engine stays on parametricEngine); freemiumTiers
  // delegates its money path to embeddedFactory's Q1 procedures. Router
  // count 471 → 473 (sprint95 gate updated).
  parametricMember: parametricMemberRouter,
  freemiumTiers: freemiumTiersRouter,
  // R3 batch 1 (2026-10-01, R3): member surfaces for orphan domains.
  // memberClaims.fileClaim re-verifies policy ownership then delegates to
  // insuranceWorkflows.fileClaim. Router count 473 -> 478 (sprint95 gate
  // updated with measured value).
  memberPolicies: memberPoliciesRouter,
  memberTelematics: memberTelematicsRouter, // 2026-12-02 W9-C lead merge
  memberClaims: memberClaimsRouter,
  // 2026-12-05 (W45b): community giveback pool summary.
  communityGiveback: communityGivebackRouter,
  // 2026-12-05 (W46): omnichannel support intake.
  supportIntake: supportIntakeRouter,
  // 2026-12-05 (W47b): Partner360 deep profile.
  partner360: partner360Router,
  memberClaimsAi: memberClaimsAiRouter,
  memberHelpDesk: memberHelpDeskRouter,
  memberLoyalty: memberLoyaltyRouter,
  memberReferrals: memberReferralsRouter,
  // R3 batch 2 (2026-10-01, R3-b2): member savings/accounts, disputes,
  // payments. savingsProducts deposit/withdraw (fabricated funds) and
  // unscoped listAccounts (IDOR) deliberately NOT exposed; premiumTopUp.topUp
  // funds path deferred (financialProcedure denies role user — dedicated
  // reviewed wave); memberPayments is READ-ONLY. Router count 478 -> 481
  // (sprint95 gate updated with measured value).
  memberSavings: memberSavingsRouter,
  memberIdentity: memberIdentityRouter,
  memberDisputes: memberDisputesRouter,
  memberPayments: memberPaymentsRouter,
  // R3 batch 3 (2026-10-01, R3-b3): READ-ONLY member rails. cashIn/cashOut/
  // vend/pay funds mutations deferred (financialProcedure denies role user);
  // fxRates.updateRates/refresh (broken authz — any authed user could
  // overwrite the global rate book) never exposed. Router count 481 -> 485.
  memberMobileMoney: memberMobileMoneyRouter,
  // W11-B1a (2026-10-05): member payee directory — caller-scoped list/
  // rename/remove over payee_directory; recording is server-side only
  // (memberFunds confirm success path). Router count +1.
  memberPayees: memberPayeesRouter,
  // W11-B2 (2026-10-24): UX instrumentation — track (batch, idempotent),
  // mySummary (caller-scoped transparency), adminFunnel (admin-only
  // aggregate). Router count +1.
  memberUxEvents: memberUxEventsRouter,
  // W11-B3a (2026-10-24): heuristic intelligence — nextBestActions /
  // recurringCandidates / amountAnomalyCheck. Read-only caller-scoped
  // suggestions computed from real data; no writes, no new tables.
  // Router count +1.
  memberInsights: memberInsightsRouter,
  // W11-B4a (2026-10-24): deterministic NL omnibox parser — parseIntent
  // (parse-only proposal, NO execute; client drives the validated funds
  // mutations) + resolvePayeeHint. Router count 497 -> 498 (sprint95 gate
  // updated with measured value).
  memberIntent: memberIntentRouter,
  // W11-B4c-1 (2026-10-25): OCR bill-scan parse — honest fail-closed
  // (unavailable/error/low_confidence → manual_entry; no fabrication),
  // 30/hour PG-count rate limit, no image persistence, no funds writes.
  // Router count 498 -> 499 (sprint95 gate updated with measured value).
  memberFxRates: memberFxRatesRouter,
  // R3 batch 5 (2026-10-01, R3-b5): member beneficiaries/renewals/
  // endorsements/quote-cart. insuranceWorkflows requestRenewal/
  // requestEndorsement IDORs closed via memberGuards.assertPolicyOwnershipDual;
  // quote cart binds resolved customers.id (never input customerId);
  // payRenewal/premium funds deferred to funds wave. Router count 486 -> 490.
  memberBeneficiaries: memberBeneficiariesRouter,
  memberRenewals: memberRenewalsRouter,
  memberEndorsements: memberEndorsementsRouter,
  memberQuotes: memberQuotesRouter,
  // R3 batch 6 (2026-10-01, R3-b6): member onboarding progress / feedback /
  // phone OTP surfaces. Router count 491 -> 494 (includes actuarialRatesAdmin).
  memberOnboarding: memberOnboardingRouter,
  memberFeedback: memberFeedbackRouter,
  memberPhone: memberPhoneRouter,
  // Actuarial Wave A1 (2026-10-01, A1): admin-gated rating table lifecycle
  // (draft->filed->active->retired, versioned, hash-chained audit). The
  // fail-closed pricing engine (server/lib/ratingEngine.ts) reads only
  // active filed rates; quote-path rewiring is stage A1b.
  // Router count 490 -> 491.
  actuarialRatesAdmin: actuarialRatesAdminRouter,
  // 2026-11-29 (C6 port, closes T-C5-1): W34-D actuary engine surface ported
  // from the deleted insureportal/ tree. `actuary` = read/quote surface
  // (rateQuote/reserveEstimate/capitalReport/adequacyMonitor/accumulationMap/
  // referrals), `actuaryAdmin` = actuary_admin-gated lifecycle surface
  // (upsertRateVersion/approveRun/upsertAssumptionSet/manageReferralRules),
  // both behind the fail-closed Permify guard in
  // server/routers/actuaryRoleGuard.ts. Relationship to actuarialRatesAdmin
  // (disjoint tables, dual-registry — documented, not drift) is in the
  // actuaryAdmin.ts header. Router FILE count 506 -> 509, measured via
  // ls server/routers/*.ts | grep -v '\.test\.' | wc -l (sprint95's honest
  // count; the historical "Router count N" comments above use an older,
  // drifted metric — 542 keys are registered at this head, measured by
  // counting top-level appRouter entries — so this note cites only the
  // measured file count).
  actuary: actuaryRouter,
  actuaryAdmin: actuaryAdminRouter,
  // 2026-12-01 (W8-A): memberCheckout = quote->bind checkout behind the
  // W5-A sacred bind gate (approved UW referral OR authority tier,
  // N50m cap, canonical resolveRating; bound-but-unpaid honesty).
  // memberChannel = phone-scoped member channel surface. Router FILE
  // count 495 -> 497 (sprint95 honest count, bumped same PR).
  memberCheckout: memberCheckoutRouter,
  memberChannel: memberChannelRouter,
  // 2026-12-01 (W8-B): claimsStaff = admin-gated claims workbench
  // calling W5-B core libs DIRECTLY (claimSettlement/claimSla — no
  // createCaller: unprefixed paths are always FORBIDDEN by the
  // financial permify gate, verifier finding B3). ussdChannel =
  // serviceAuth-gated USSD FNOL/session surface. Router FILE count
  // 497 -> 499 (sprint95 honest count, bumped same PR).
  claimsStaff: claimsStaffRouter,
  ussdChannel: ussdChannelRouter,
  // 2026-12-02 (W10-B lead merge): partner registry/vetting/lab orders/repair
  // estimates, API-key partner surface, medical exam verification + bind gate.
  partnerNetwork: partnerNetworkRouter,
  partnerApi: partnerApiRouter,
  medicalExams: medicalExamsRouter,
  // 2026-12-05 (W50): embedding evidence — duplicate/consistency scoring.
  mediaEvidence: mediaEvidenceRouter,
  // 2026-12-02 (W10-C lead merge): expert task routing, triage, capacity.
  expertRouting: expertRoutingRouter,
  // 2026-12-02 (W10-A lead merge): rollout state machine + NIIRA filing gate,
  // cyber appraisal scoring/tiers.
  productRollout: productRolloutRouter,
  cyberRisk: cyberRiskRouter,
  // 2026-12-02 (W11 lead merge): autopay enroll/pause/resume/cancel + debit
  // history. Ownership dual-asserted; cancel requires a reason.
  memberAutopay: memberAutopayRouter,
  // 2026-12-02 (W17-A): lakehouse freshness + bronze lag admin surface
  lakehouseAdmin: lakehouseAdminRouter,
  // 2026-12-02 W14: spec-alignment core — public dashboard (00a707), declinature
  // taxonomy (00a712), clause-14 machinery (00a713). Router count +3.
  publicDashboard: publicDashboardRouter,
  declinature: declinatureRouter,
  partnerStp: partnerStpRouter,
  // 2026-12-02 (W16): public LLM advisor — estimate (real ratingEngine),
  // advise (catalog-grounded LLM, abuse-guarded), captureLead (NDPR-minimal).
  publicAdvisor: publicAdvisorRouter,
  // 2026-12-02 (W19): partner-networks expansion.
  bancassurancePartner: bancassurancePartnerRouter,
  fintechPartner: fintechPartnerRouter,
  verificationHub: verificationHubRouter,
  telcoBilling: telcoBillingRouter,
  groupSchemes: groupSchemesRouter,
  partnerNetworkW19: partnerNetworkW19Router,
});

export type AppRouter = typeof appRouter;
