-- 0108_w10a_product_rollout.sql (W10-A, 2026-12-01) — Product Rollout
-- Governance + Cyber Risk Appraisal tables.
--
-- Idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING / ADD VALUE IF NOT
-- EXISTS). Matches the 0096/0100/0101/0103 hand-written style.

-- ── Extend coverage_type enum with cyber ────────────────────────────────────
-- 2026-12-01 (W10-A): cyber insurance product line. The enum is used by
-- insuranceProducts.coverageType and policies.coverageType. IF NOT EXISTS
-- makes this safe if a subsequent migration or manual ALTER has already
-- added it.
ALTER TYPE "coverage_type" ADD VALUE IF NOT EXISTS 'cyber';

-- ── Extend act_product_line enum with cyber ─────────────────────────────────
-- 2026-12-01 (W10-A): cyber actuarial product line for rate versioning.
ALTER TYPE "act_product_line" ADD VALUE IF NOT EXISTS 'cyber';

-- ── Product rollout state ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "product_rollout_states" (
  "id" serial PRIMARY KEY NOT NULL,
  "product_id" integer NOT NULL,
  "state" varchar(16) NOT NULL,          -- draft | filing | pilot | active | suspended | retired
  "state_changed_by" integer,
  "reason" text,
  "pilot_max_policies" integer,
  "pilot_max_sum_insured_kobo" numeric(18,0),
  "pilot_loss_ratio_report_id" integer,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "pr_state_product_idx" ON "product_rollout_states" ("product_id");
CREATE INDEX IF NOT EXISTS "pr_state_state_idx" ON "product_rollout_states" ("state");

-- ── Product rollout event log (append-only) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS "product_rollout_events" (
  "id" serial PRIMARY KEY NOT NULL,
  "product_id" integer NOT NULL,
  "from_state" varchar(16) NOT NULL,
  "to_state" varchar(16) NOT NULL,
  "changed_by" integer,
  "reason" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "pr_event_product_idx" ON "product_rollout_events" ("product_id");
CREATE INDEX IF NOT EXISTS "pr_event_by_idx" ON "product_rollout_events" ("changed_by");

-- ── Product rollout checklist ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "product_rollout_checklist" (
  "id" serial PRIMARY KEY NOT NULL,
  "product_id" integer NOT NULL,
  "item_key" varchar(64) NOT NULL,
  "label" text NOT NULL,
  "satisfied" boolean DEFAULT false NOT NULL,
  "evidence_ref" varchar(256),
  "satisfied_by" integer,
  "satisfied_at" timestamp,
  "required_for_states" varchar(64) NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "pr_check_product_item_idx" ON "product_rollout_checklist" ("product_id", "item_key");

-- ── Cyber risk assessment ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "cyber_risk_assessments" (
  "id" serial PRIMARY KEY NOT NULL,
  "tenant_id" integer NOT NULL,
  "application_ref" varchar(128) NOT NULL,
  "organization_name" varchar(256) NOT NULL,
  "answers" jsonb NOT NULL,
  "section_scores" jsonb,
  "overall_score" numeric(6,2),
  "risk_tier" varchar(16),               -- low | medium | high | critical
  "assessed_by" integer,
  "assessed_at" timestamp,
  "questionnaire_version" varchar(32) NOT NULL,
  "referral_application_id" integer,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "cra_tenant_app_idx" ON "cyber_risk_assessments" ("tenant_id", "application_ref");
CREATE INDEX IF NOT EXISTS "cra_tier_idx" ON "cyber_risk_assessments" ("risk_tier");

-- ── Backfill: grandfather existing products as active ────────────────────────
-- 2026-12-01 (W10-A fix1, F1): the rollout gate (assertRolloutGate in
-- insuranceWorkflows.ts) fires on EVERY bind. Without this backfill, every
-- existing product (created before W10-A) has no product_rollout_states row
-- → bind throws ROLLOUT_GATE PRECONDITION_FAILED. Products created AFTER
-- this migration are correctly gated by the lifecycle (they must go through
-- initiateRollout → draft → filing → pilot → active).
--
-- Idempotent: ON CONFLICT on the unique product_id index + EXISTS guard on
-- events prevents duplicate rows on re-apply.
INSERT INTO "product_rollout_states" ("product_id", "state", "state_changed_by", "reason", "created_at", "updated_at")
SELECT id, 'active', NULL, 'W10-A backfill: pre-governance product grandfathered active', now(), now()
FROM "insurance_products"
ON CONFLICT ("product_id") DO NOTHING;

INSERT INTO "product_rollout_events" ("product_id", "from_state", "to_state", "changed_by", "reason", "created_at")
SELECT p.id, '(none)', 'active', NULL, 'W10-A backfill: pre-governance product grandfathered active', now()
FROM "insurance_products" p
WHERE NOT EXISTS (
  SELECT 1 FROM "product_rollout_events" e
  WHERE e.product_id = p.id AND e.to_state = 'active' AND e.reason LIKE 'W10-A backfill%'
);
