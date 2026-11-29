-- 0097_decon_drop_erp_vertical.sql — 2026-11-29 (DECON wave)
--
-- Drops the non-insurance ERP vertical's tables and enums. The erp router,
-- ERPConfigTab admin surface, erpRetryWorker, and the management.erp /
-- analytics.getErpSyncStats / resilience.retryDeadLetter procedures were
-- removed in the same wave (decon-audit REMOVE class; user directive
-- 2026-11-27: platform scope is insurance only).
--
-- Idempotent: IF EXISTS guards make replay a no-op. No data of KEEP-class
-- features is touched; shared tables (transactions, audit_log, agents,
-- payee_directory) are unaffected. Historical migrations 0011/0012/0015/0016
-- that created these objects are immutable history and intentionally not
-- rewritten.

DROP TABLE IF EXISTS "erp_sync_log";
DROP TABLE IF EXISTS "erp_config";
DROP TYPE IF EXISTS "erp_sync_status";
DROP TYPE IF EXISTS "erp_type";
