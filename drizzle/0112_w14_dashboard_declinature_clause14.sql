-- Migration 0112 — W14 Spec-Alignment Core (2026-12-02)
-- §07 Public Claims Dashboard, §12 Declinature Taxonomy, §13 Clause-14 Machinery
-- Tables are append-only; no edits to existing tables.

-- ───────────────────────────────────────────────────────────────────────────
-- §07 — Dashboard metrics snapshot (materialized from ledger, no manual edit)
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS dashboard_metrics (
  id            SERIAL PRIMARY KEY,
  week_ending   DATE NOT NULL,
  methodology_version VARCHAR(16) NOT NULL,
  d1_claims_received            INTEGER NOT NULL,
  d2_claims_paid_count          INTEGER NOT NULL,
  d3_claims_paid_value_kobo     BIGINT NOT NULL,
  d4_median_days_to_payment     NUMERIC(6,2) NOT NULL,
  d5_pct_inside_promise         NUMERIC(5,2),
  d6_open_claims_over_30d       INTEGER NOT NULL,
  sample_size_flag              BOOLEAN NOT NULL DEFAULT FALSE,
  created_at                    TIMESTAMP NOT NULL DEFAULT NOW(),
  refreshed_at                  TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT dashboard_metrics_week_ending_uidx UNIQUE (week_ending)
);

CREATE INDEX IF NOT EXISTS dashboard_metrics_week_ending_idx ON dashboard_metrics(week_ending);

-- ───────────────────────────────────────────────────────────────────────────
-- §12 — Declinature taxonomy: 6 families + uncoded bucket
-- ───────────────────────────────────────────────────────────────────────────
CREATE TYPE declinature_family AS ENUM ('C', 'D', 'E', 'F', 'L', 'U');

CREATE TABLE IF NOT EXISTS declinature_codes (
  id                      SERIAL PRIMARY KEY,
  code                    VARCHAR(8) NOT NULL UNIQUE,
  family                  declinature_family NOT NULL,
  description             TEXT NOT NULL,
  enters_d7_denominator   BOOLEAN NOT NULL,
  customer_right_of_appeal BOOLEAN NOT NULL DEFAULT TRUE,
  created_at              TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Seed the 6 families
INSERT INTO declinature_codes (code, family, description, enters_d7_denominator, customer_right_of_appeal)
VALUES
  ('C', 'C', 'Coverage — claim outside policy terms or sum insured', true, true),
  ('D', 'D', 'Documentation — missing or insufficient evidence (curable)', true, true),
  ('E', 'E', 'Process / customer-driven — withdrawal, non-response, cooling-off', false, true),
  ('F', 'F', 'Fraud — material misrepresentation or staged loss', true, false),
  ('L', 'L', 'Legal / policy-legal — regulatory bar or exclusion clause', true, true),
  ('U', 'U', 'Uncoded — control failure, pending classification', false, true)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS claim_declines (
  id                    SERIAL PRIMARY KEY,
  claim_id              INTEGER NOT NULL UNIQUE,
  primary_code          VARCHAR(8) NOT NULL,
  secondary_code_1      VARCHAR(8),
  secondary_code_2      VARCHAR(8),
  coded_by              INTEGER NOT NULL,
  second_coder          INTEGER,
  amount_kobo           BIGINT NOT NULL,
  customer_visible_at   TIMESTAMP,
  created_at            TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS claim_declines_claim_uidx ON claim_declines(claim_id);
CREATE INDEX IF NOT EXISTS claim_declines_primary_code_idx ON claim_declines(primary_code);
CREATE INDEX IF NOT EXISTS claim_declines_coded_by_idx ON claim_declines(coded_by);

-- ───────────────────────────────────────────────────────────────────────────
-- §13 — Clause-14: policy capture fields (bind-blocking validation)
-- NDPR: raw NIN/BVN NEVER stored; token reference only.
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS policy_captures (
  id                  SERIAL PRIMARY KEY,
  policy_id           INTEGER,
  quote_id            INTEGER,
  verified_mobile     VARCHAR(20),
  nin_bvn_token_ref   VARCHAR(256),
  imei_serial         VARCHAR(64),
  item_photo_ref      VARCHAR(512),
  geo_lat             NUMERIC(10,8),
  geo_lng             NUMERIC(11,8),
  captured_at         TIMESTAMP,
  agent_terminal_id   VARCHAR(64),
  capture_complete    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at          TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS policy_captures_policy_uidx ON policy_captures(policy_id);
CREATE UNIQUE INDEX IF NOT EXISTS policy_captures_quote_uidx ON policy_captures(quote_id);

-- ───────────────────────────────────────────────────────────────────────────
-- §13 — Partner STP monthly reporting + consequence ladder
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS partner_stp_monthly (
  id                          SERIAL PRIMARY KEY,
  partner_id                  INTEGER NOT NULL,
  year_month                  VARCHAR(7) NOT NULL,
  claims_decided              INTEGER NOT NULL,
  claims_paid_without_human_touch INTEGER NOT NULL,
  stp_rate_pct                NUMERIC(5,2) NOT NULL,
  capture_failures            INTEGER NOT NULL,
  capture_accuracy_pct        NUMERIC(5,2),
  created_at                  TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT partner_stp_monthly_partner_month_uidx UNIQUE (partner_id, year_month)
);

CREATE INDEX IF NOT EXISTS partner_stp_monthly_year_month_idx ON partner_stp_monthly(year_month);

CREATE TABLE IF NOT EXISTS partner_stp_ladder (
  id                      SERIAL PRIMARY KEY,
  partner_id              INTEGER NOT NULL UNIQUE,
  stp_rate_2m_avg         NUMERIC(5,2),
  commission_adjustment   VARCHAR(16) NOT NULL DEFAULT 'none',
  binding_suspended       BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at              TIMESTAMP NOT NULL DEFAULT NOW()
);
