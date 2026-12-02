-- Migration 0121_w26_claims_engine — W26 claims engine completion (2026-12-05)
-- STP rule traces, initial reserve formulas, recovery approval workflow
-- Idempotent: IF NOT EXISTS / ADD COLUMN IF NOT EXISTS throughout.

-- 1. STP rule trace rows — auditable record of which rules fired for every auto-decision.
CREATE TABLE IF NOT EXISTS claim_stp_rule_traces (
    id serial PRIMARY KEY,
    claim_id integer NOT NULL,
    rule_family varchar(32) NOT NULL,
    rule_name varchar(64) NOT NULL,
    passed boolean NOT NULL,
    reason text,
    evaluated_at timestamp NOT NULL DEFAULT now(),
    evaluated_by integer,
    CONSTRAINT cstrt_rule_family CHECK (rule_family IN ('eligibility','amount','fraud_gate','document_completeness','waiting_period','exclusion','coverage_match','duplicate_claim'))
);
CREATE INDEX IF NOT EXISTS cstrt_claim_idx ON claim_stp_rule_traces (claim_id);
CREATE INDEX IF NOT EXISTS cstrt_family_idx ON claim_stp_rule_traces (rule_family, evaluated_at);

-- 2. Per-LOB initial case reserve formulas (product-as-data).
CREATE TABLE IF NOT EXISTS claim_initial_reserve_formulas (
    id serial PRIMARY KEY,
    lob varchar(32) NOT NULL,
    cause_code varchar(32),
    severity_band varchar(16),
    base_amount numeric(18,2) NOT NULL,
    multiplier numeric(5,4) DEFAULT '1.0000' NOT NULL,
    min_amount numeric(18,2) DEFAULT '0.00' NOT NULL,
    max_amount numeric(18,2) DEFAULT '999999999.99' NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    effective_from timestamp NOT NULL DEFAULT now(),
    effective_to timestamp,
    created_by integer,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now(),
    CONSTRAINT cirf_lob_severity_unique UNIQUE (lob, cause_code, severity_band, effective_from)
);
CREATE INDEX IF NOT EXISTS cirf_lob_idx ON claim_initial_reserve_formulas (lob, is_active, effective_from);

-- 3. Recovery approval workflow — add approval chain columns if they do not already exist.
ALTER TABLE claim_recoveries
    ADD COLUMN IF NOT EXISTS reviewed_by integer,
    ADD COLUMN IF NOT EXISTS reviewed_at timestamp,
    ADD COLUMN IF NOT EXISTS approved_by integer,
    ADD COLUMN IF NOT EXISTS approved_at timestamp,
    ADD COLUMN IF NOT EXISTS gl_posted boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS tb_transfer_id varchar(128);

-- 4. Reserve movements audit — every reserve change (increase/decrease) is a row.
ALTER TABLE claim_reserves
    ADD COLUMN IF NOT EXISTS movement_type varchar(16) NOT NULL DEFAULT 'initial',
    ADD COLUMN IF NOT EXISTS prior_amount numeric(18,2),
    ADD COLUMN IF NOT EXISTS actor_id integer;
