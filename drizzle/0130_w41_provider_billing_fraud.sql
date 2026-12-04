-- 2026-12-04 (W41): health provider billing fraud — durable pre-auths + billing alerts.
--
-- provider_preauths: pre-authorizations previously lived ONLY in audit_log
-- (append-only text — not joinable at claim time). A claim citing a preauth
-- ref could not be verified against the quoted price. This table makes the
-- preauth a first-class row: provider_code + service_code + quoted_price
-- snapshot, so claim-time checks can compare billed vs quoted honestly.
--
-- provider_billing_alerts: durable output of the billing-fraud assessment
-- (duplicate_service, unbundling, price_over_tariff, preauth_mismatch,
-- no_preauth_high_value, provider_velocity). One OPEN alert per
-- (provider_code, claim_id, alert_type) — the partial unique index dedupes
-- repeat assessments of the same claim.

CREATE TABLE IF NOT EXISTS provider_preauths (
  id serial PRIMARY KEY,
  tenant_id integer NOT NULL DEFAULT 0,
  pre_auth_ref varchar(64) NOT NULL UNIQUE,
  provider_code varchar(64) NOT NULL,
  service_code varchar(64) NOT NULL,
  member_ref varchar(128),
  quoted_price numeric(18,2) NOT NULL,
  currency varchar(8) NOT NULL DEFAULT 'NGN',
  tariff_id integer,
  notes text,
  status varchar(16) NOT NULL DEFAULT 'submitted',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pp_provider_idx ON provider_preauths (provider_code, created_at DESC);
CREATE INDEX IF NOT EXISTS pp_member_idx ON provider_preauths (member_ref, created_at DESC);

CREATE TABLE IF NOT EXISTS provider_billing_alerts (
  id serial PRIMARY KEY,
  tenant_id integer NOT NULL DEFAULT 0,
  provider_code varchar(64) NOT NULL,
  claim_id integer NOT NULL,
  alert_type varchar(32) NOT NULL,
  severity varchar(8) NOT NULL,           -- high | medium
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(16) NOT NULL DEFAULT 'open',  -- open | reviewed | dismissed
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pba_open_dedupe_idx
  ON provider_billing_alerts (provider_code, claim_id, alert_type)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS pba_provider_idx ON provider_billing_alerts (provider_code, created_at DESC);
