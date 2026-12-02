-- 0120_w25_uw_engine.sql (W25, 2026-12-04) — underwriting engine completion.
--
-- Closes Stage 3 of plan.md:
--   1. quote_rating_stages      — 6-stage rating persistence per quote
--   2. pricing_override_signoffs — pricing governance sign-off (who/why/when)
--   3. uw_appetite_rules        — appetite-as-data (accept/reject/refer per LoB)
--
-- Idempotent (IF NOT EXISTS) — safe to re-apply.

-- ── 1. Quote rating stages ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "quote_rating_stages" (
  "id" serial PRIMARY KEY NOT NULL,
  "quote_id" integer NOT NULL,
  "stage_number" integer NOT NULL,
  "stage_name" varchar(32) NOT NULL,
  "input_json" jsonb NOT NULL,
  "output_amount" numeric(18,2) NOT NULL,
  "computed_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "qrs_quote_stage_idx" ON "quote_rating_stages" ("quote_id", "stage_number");
CREATE INDEX IF NOT EXISTS "qrs_quote_idx" ON "quote_rating_stages" ("quote_id");

-- ── 2. Pricing override sign-offs ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "pricing_override_signoffs" (
  "id" serial PRIMARY KEY NOT NULL,
  "quote_id" integer NOT NULL UNIQUE,
  "rating_engine_premium" numeric(18,2) NOT NULL,
  "approved_premium" numeric(18,2) NOT NULL,
  "deviation_pct" numeric(7,2) NOT NULL,
  "reason" text NOT NULL,
  "approved_by" integer NOT NULL,
  "approved_by_tier" varchar(32) NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "pos_quote_idx" ON "pricing_override_signoffs" ("quote_id");
CREATE INDEX IF NOT EXISTS "pos_approved_by_idx" ON "pricing_override_signoffs" ("approved_by");

-- ── 3. UW appetite rules ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "uw_appetite_rules" (
  "id" serial PRIMARY KEY NOT NULL,
  "coverage_type" varchar(32) NOT NULL,
  "rule_class" varchar(64) NOT NULL,
  "condition_field" varchar(64) NOT NULL,
  "condition_op" varchar(16) NOT NULL,
  "condition_value" text NOT NULL,
  "decision" varchar(16) NOT NULL,
  "priority" integer DEFAULT 100 NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "reason_template" text,
  "created_by" integer,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "uar_lob_class_idx" ON "uw_appetite_rules" ("coverage_type", "rule_class");
CREATE INDEX IF NOT EXISTS "uar_active_idx" ON "uw_appetite_rules" ("coverage_type", "is_active", "priority");

-- ── Seed: appetite rules for Nigerian market (fail-closed baseline) ──────────
-- Motor: reject vehicles > 15 years on comprehensive
INSERT INTO "uw_appetite_rules"
  ("coverage_type", "rule_class", "condition_field", "condition_op", "condition_value", "decision", "priority", "reason_template")
VALUES
  ('motor', 'vehicle_age_comprehensive', 'vehicleAgeYears', 'gt', '15', 'reject', 10, 'Vehicle age {{value}} years exceeds 15-year comprehensive limit'),
  ('motor', 'salvage_title', 'hasSalvageTitle', 'eq', 'true', 'reject', 10, 'Salvage-title vehicles are outside appetite'),
  ('property', 'flood_plain', 'inFloodPlain', 'eq', 'true', 'refer', 20, 'Flood-plain location requires senior underwriter review'),
  ('property', 'unoccupied_180d', 'unoccupiedDays', 'gte', '180', 'reject', 10, 'Unoccupied > 180 days is outside appetite'),
  ('health', 'terminal_pre_existing', 'hasTerminalPreExisting', 'eq', 'true', 'reject', 5, 'Terminal pre-existing conditions are outside appetite'),
  ('life', 'si_income_ratio', 'siToAnnualIncomeRatio', 'gt', '20', 'refer', 30, 'SI exceeds 20x annual income — financial underwriting required'),
  ('micro', 'si_cap', 'sumInsured', 'gt', '2000000', 'reject', 5, 'Microinsurance SI capped at ₦2M per NAICOM guidelines')
ON CONFLICT DO NOTHING;
