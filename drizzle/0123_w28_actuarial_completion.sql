-- Migration 0123_w28_actuarial_completion.sql
-- 2026-12-03 W28: actuarial engine completion — IFRS17 PAA, RBC capital,
-- reinsurance claim cessions, model governance.
-- Idempotent: IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / DO-block guards.
-- Raw SQL double-quotes for camelCase per project convention.

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. act_ifrs17_cohorts — per-cohort PAA measurement outputs
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS act_ifrs17_cohorts (
  id serial PRIMARY KEY,
  run_id integer NOT NULL REFERENCES act_ifrs17_runs(id),
  cohort_key varchar(64) NOT NULL,
  measurement_model varchar(8) NOT NULL DEFAULT 'PAA',
  written_premium_kobo bigint NOT NULL CHECK (written_premium_kobo >= 0),
  coverage_period_days integer NOT NULL CHECK (coverage_period_days > 0),
  days_elapsed integer NOT NULL CHECK (days_elapsed >= 0),
  unearned_premium_reserve_kobo bigint NOT NULL,
  risk_adjustment_kobo bigint NOT NULL DEFAULT 0,
  lrc_kobo bigint NOT NULL,
  lic_kobo bigint NOT NULL,
  onerous boolean NOT NULL DEFAULT false,
  loss_component_kobo bigint NOT NULL DEFAULT 0,
  ibnr_run_id integer REFERENCES act_ibnr_runs(id),
  inputs_hash varchar(64) NOT NULL,
  code_version varchar(64) NOT NULL,
  tenant_id integer,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS actifrs17cohort_run_key_idx
  ON act_ifrs17_cohorts (run_id, cohort_key);
CREATE INDEX IF NOT EXISTS actifrs17cohort_run_idx ON act_ifrs17_cohorts (run_id);
CREATE INDEX IF NOT EXISTS actifrs17cohort_tenant_idx ON act_ifrs17_cohorts (tenant_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. rbc_factor_versions — versioned NAICOM-style RBC factors as DATA
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS rbc_factor_versions (
  id serial PRIMARY KEY,
  version_name varchar(64) NOT NULL UNIQUE,
  effective_from date NOT NULL,
  effective_to date,
  -- per-category charge factors (stored as ratios, e.g. 0.30 = 30%)
  underwriting_factor numeric(8,4) NOT NULL DEFAULT 0.3000,
  reserving_factor numeric(8,4) NOT NULL DEFAULT 0.2500,
  credit_factor numeric(8,4) NOT NULL DEFAULT 0.1000,
  market_factor numeric(8,4) NOT NULL DEFAULT 0.0500,
  operational_factor numeric(8,4) NOT NULL DEFAULT 0.0300,
  -- operational risk floor in kobo
  operational_floor_kobo bigint NOT NULL DEFAULT 50000000,
  status varchar(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  approved_by integer,
  approved_at timestamp,
  tenant_id integer,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS rbcfv_status_idx ON rbc_factor_versions (status);
CREATE INDEX IF NOT EXISTS rbcfv_tenant_idx ON rbc_factor_versions (tenant_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. act_model_lifecycle_events — model transition audit + outbox mirror
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS act_model_lifecycle_events (
  id serial PRIMARY KEY,
  model_registry_id integer NOT NULL REFERENCES act_model_registry(id),
  from_status varchar(16) NOT NULL,
  to_status varchar(16) NOT NULL,
  transitioned_by integer NOT NULL,
  validation_report_uri varchar(512),
  reviewer_attestation text,
  reason text,
  tenant_id integer,
  created_at timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS actmle_model_idx ON act_model_lifecycle_events (model_registry_id);
CREATE INDEX IF NOT EXISTS actmle_tenant_idx ON act_model_lifecycle_events (tenant_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. ri_claim_cessions — per-claim cession records (extends ri_cessions)
-- ═══════════════════════════════════════════════════════════════════════════
-- Exact-kobo: ceded + retained === claim_amount BY CONSTRUCTION.
CREATE TABLE IF NOT EXISTS ri_claim_cessions (
  id serial PRIMARY KEY,
  tenant_id integer NOT NULL,
  treaty_id integer NOT NULL REFERENCES ri_treaties(id),
  claim_id integer NOT NULL,
  policy_id integer NOT NULL,
  claim_amount_kobo bigint NOT NULL CHECK (claim_amount_kobo >= 0),
  ceded_kobo bigint NOT NULL CHECK (ceded_kobo >= 0),
  retained_kobo bigint NOT NULL CHECK (retained_kobo >= 0),
  CONSTRAINT ck_claim_ceded_retained_eq_amount CHECK (ceded_kobo + retained_kobo = claim_amount_kobo),
  -- calculation trace for audit
  calc_trace jsonb NOT NULL DEFAULT '{}',
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed')),
  created_by integer NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS ricc_treaty_idx ON ri_claim_cessions (treaty_id);
CREATE INDEX IF NOT EXISTS ricc_claim_idx ON ri_claim_cessions (claim_id);
CREATE INDEX IF NOT EXISTS ricc_policy_idx ON ri_claim_cessions (policy_id);
CREATE INDEX IF NOT EXISTS ricc_tenant_idx ON ri_claim_cessions (tenant_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. Extend act_model_status enum with "validated" (W28 lifecycle transition)
-- ═══════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumlabel = 'validated'
      AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'act_model_status')
  ) THEN
    ALTER TYPE act_model_status ADD VALUE IF NOT EXISTS 'validated';
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. Extend act_model_registry for governance (W28)
-- ═══════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'act_model_registry' AND column_name = 'validation_report_uri'
  ) THEN
    ALTER TABLE act_model_registry ADD COLUMN validation_report_uri varchar(512);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'act_model_registry' AND column_name = 'reviewed_by'
  ) THEN
    ALTER TABLE act_model_registry ADD COLUMN reviewed_by integer;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'act_model_registry' AND column_name = 'reviewed_at'
  ) THEN
    ALTER TABLE act_model_registry ADD COLUMN reviewed_at timestamp;
  END IF;
END $$;

-- 2026-12-03 W28: migration complete. Gate: 374 tables -> 378 tables (+4),
-- 523 routers unchanged (0 new router files).
