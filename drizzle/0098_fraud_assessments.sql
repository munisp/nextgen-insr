-- 0098 (2026-11-30, W2-C / ml-audit §11 item 5): fraud_assessments — the
-- claim fraud-assessment ledger consumed by the ai-ml-platform continuous
-- training pipeline (ai-ml-platform/continuous_training/data_ingestion.py
-- ingest_fraud_signals).
--
-- ROOT CAUSE: the CT ingestion query has targeted a `fraud_assessments`
-- table since the pipeline was written, but no migration ever created it —
-- every live fraud-signal read failed 42P01 and every training batch fell
-- back to the synthetic lakehouse feature store (honestly labelled
-- synthetic since the W1-S provenance fix, but never real).
--
-- WRITE PATH (real, minimal — no fabricated historical rows): the platform's
-- real claim risk-scoring flow (server/routers/mlScoringService.ts
-- scoreClaim → server/lib/claimRiskScorer.ts, modelType 'heuristic-v1', a
-- transparent weighted formula over real claims/policies rows) now persists
-- one assessment row per scoring call: the computed score + risk band, the
-- scorer version, and the exact feature snapshot the score was computed
-- from. Rows appear only when a claim is actually scored.
--
-- COLUMN CONVENTION: snake_case, matching the sibling ML-artifact table
-- ml_score_results (drizzle/schema.additions.ts:725) — the two tables serve
-- the same scoring-ledger purpose; ml_score_results keeps its TS-facing
-- shape while fraud_assessments is the ML-training-facing ledger the CT
-- pipeline reads.
--
-- NO foreign keys declared (same convention as ml_score_results): the CT
-- reader joins claims/policies by id and must keep working for
-- audit-preserved assessment rows even if a claim row is later archived.
--
-- Idempotent: safe to re-apply (IF NOT EXISTS).
--
-- ROLLBACK (documented; crash-atomic when run as one multi-statement query):
--   DROP TABLE IF EXISTS "fraud_assessments";
CREATE TABLE IF NOT EXISTS "fraud_assessments" (
  "id" serial PRIMARY KEY,
  "claim_id" integer NOT NULL,
  "policy_id" integer,
  "score" numeric(6,5) NOT NULL,
  "risk_band" varchar(16) NOT NULL,
  "model_version" varchar(64) NOT NULL,
  "features" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "fa_claim_idx" ON "fraud_assessments" ("claim_id");
CREATE INDEX IF NOT EXISTS "fa_created_at_idx" ON "fraud_assessments" ("created_at");
