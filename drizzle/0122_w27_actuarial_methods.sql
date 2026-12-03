-- Migration 0122_w27_actuarial_methods.sql
-- 2026-12-06 W27: actuarial methods core — GLM pricing + IBNR engine tables.
-- Idempotent: IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / DO-block guards.
-- Raw SQL double-quotes for camelCase per project convention.

-- ── 1. Extend act_model_type enum for GLM models ───────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_enum e ON t.oid = e.enumtypid
    WHERE t.typname = 'act_model_type' AND e.enumlabel = 'freq_glm_poisson'
  ) THEN
    ALTER TYPE act_model_type ADD VALUE 'freq_glm_poisson';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_enum e ON t.oid = e.enumtypid
    WHERE t.typname = 'act_model_type' AND e.enumlabel = 'sev_glm_gamma'
  ) THEN
    ALTER TYPE act_model_type ADD VALUE 'sev_glm_gamma';
  END IF;
END $$;

-- ── 2. act_glm_runs — persisted GLM pricing model runs ─────────────────────
-- Every run captures inputs hash + code version + outputs for 12-month
-- reproducibility (spec v1.3 §7, auditable-by-default principle).
CREATE TABLE IF NOT EXISTS act_glm_runs (
  id serial PRIMARY KEY,
  product_line_id integer NOT NULL REFERENCES act_product_lines(id),
  run_type varchar(32) NOT NULL DEFAULT 'pricing',
  -- deterministic inputs snapshot: hash of the SQL query + parameter set
  inputs_hash varchar(64) NOT NULL,
  -- git commit / code version that produced the output
  code_version varchar(64) NOT NULL,
  -- model artefact reference (foreign key to act_model_registry when a
  -- persisted model is used; NULL for ad-hoc runs on current data).
  model_registry_id integer REFERENCES act_model_registry(id),
  -- frequency GLM output: relativity factors per risk characteristic
  freq_output jsonb,
  -- severity GLM output: relativity factors per risk characteristic
  sev_output jsonb,
  -- Bühlmann-Straub blended pure premium per segment
  blended_premium jsonb,
  -- overall portfolio statistics from the run
  portfolio_stats jsonb NOT NULL DEFAULT '{}',
  -- run lifecycle: draft → running → completed | failed
  status varchar(32) NOT NULL DEFAULT 'draft',
  -- error details when status = 'failed'
  error_detail text,
  approved_by integer,
  approved_at timestamp,
  tenant_id integer,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);

-- Unique constraint: same inputs + code_version → deterministic (idempotent)
CREATE UNIQUE INDEX IF NOT EXISTS actglm_inputs_hash_code_idx
  ON act_glm_runs (product_line_id, inputs_hash, code_version);
CREATE INDEX IF NOT EXISTS actglm_status_idx ON act_glm_runs (status);
CREATE INDEX IF NOT EXISTS actglm_tenant_idx ON act_glm_runs (tenant_id);
CREATE INDEX IF NOT EXISTS actglm_created_at_idx ON act_glm_runs (created_at);

-- ── 3. act_ibnr_runs — persisted IBNR run results ──────────────────────────
-- Triangle snapshot + selected LDFs + ultimate + IBNR per origin year.
-- 12-month reproducibility: re-executing on the same snapshot returns
-- identical outputs (deterministic given snapshot).
CREATE TABLE IF NOT EXISTS act_ibnr_runs (
  id serial PRIMARY KEY,
  product_line_id integer NOT NULL REFERENCES act_product_lines(id),
  valuation_date date NOT NULL,
  method varchar(32) NOT NULL DEFAULT 'chainladder',
  -- hash of the triangle-building SQL + valuation_date (deterministic key)
  inputs_hash varchar(64) NOT NULL,
  code_version varchar(64) NOT NULL,
  -- origin year × development period triangle (JSON: {origin: {dev: value}})
  triangle_snapshot jsonb NOT NULL,
  -- selected link-ratio development factors
  selected_ldfs jsonb NOT NULL,
  -- ultimate loss per origin year
  ultimate_by_origin jsonb NOT NULL,
  -- IBNR per origin year
  ibnr_by_origin jsonb NOT NULL,
  total_ibnr numeric(18,2) NOT NULL,
  total_ultimate numeric(18,2) NOT NULL,
  -- a-priori expected loss ratio (used in BF method)
  apriori_elr numeric(18,4),
  -- Bornhuetter-Ferguson weights per origin (when method = 'bf')
  bf_weights jsonb,
  -- run status
  status varchar(32) NOT NULL DEFAULT 'draft',
  error_detail text,
  approved_by integer,
  approved_at timestamp,
  tenant_id integer,
  created_at timestamp DEFAULT now() NOT NULL,
  updated_at timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS actibnr_inputs_hash_code_idx
  ON act_ibnr_runs (product_line_id, valuation_date, method, inputs_hash, code_version);
CREATE INDEX IF NOT EXISTS actibnr_status_idx ON act_ibnr_runs (status);
CREATE INDEX IF NOT EXISTS actibnr_tenant_idx ON act_ibnr_runs (tenant_id);
CREATE INDEX IF NOT EXISTS actibnr_valuation_idx ON act_ibnr_runs (valuation_date);

-- ── 4. outbox_messages topic index for actuarial events ────────────────────
-- Existing outbox_messages table already has status, attempts, created_at.
-- Add a partial index for the actuarial.run_completed topic to speed
-- relay-consumer polling (W27: outbox pattern for run events).
CREATE INDEX IF NOT EXISTS obm_actuarial_topic_pending_idx
  ON outbox_messages (topic, status, created_at)
  WHERE topic = 'actuarial.run_completed';

-- 2026-12-06 W27: migration complete. Gate: 372 tables -> 374 tables (+2),
-- 522 routers -> 523 routers (+1 actuarialMethods).
