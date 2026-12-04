-- 0128_w35_trust_contract.sql — 2026-12-04 (W35)
-- Trust-contract + product-pack tables from the Trust Dividend / Premiere
-- Position gap closure. 10 new tables (gate 392 -> 402). All additive.

-- 1. Automatic SLA penalty credits (Promise-with-a-price: N5,000/working day
--    late, credited without the customer asking).
CREATE TABLE IF NOT EXISTS claim_sla_penalties (
  id                  serial PRIMARY KEY,
  claim_id            integer NOT NULL,
  breach_id           integer NOT NULL,
  working_days_late   integer NOT NULL,
  amount_kobo         bigint NOT NULL,
  status              varchar(16) NOT NULL DEFAULT 'accrued', -- accrued|credited|failed
  payout_ref          varchar(64),
  tb_transfer_id      varchar(64),
  credited_at         timestamp,
  metadata            jsonb,
  created_at          timestamp NOT NULL DEFAULT now(),
  updated_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS claim_sla_penalties_claim_uniq ON claim_sla_penalties (claim_id);
CREATE INDEX IF NOT EXISTS claim_sla_penalties_status_idx ON claim_sla_penalties (status) WHERE status = 'accrued';

-- 2. Diaspora rail: remittance-partner webhook idempotency + sender linkage.
CREATE TABLE IF NOT EXISTS diaspora_remittance_events (
  id                  serial PRIMARY KEY,
  partner_code        varchar(64) NOT NULL,
  event_ref           varchar(128) NOT NULL,
  sender_ref          varchar(128) NOT NULL,
  beneficiary_customer_id integer,
  amount_source       numeric(18,2) NOT NULL,
  source_currency     varchar(3) NOT NULL,
  amount_ngn          numeric(18,2),
  fx_rate             numeric(18,6),
  product_code        varchar(64),
  status              varchar(24) NOT NULL DEFAULT 'received', -- received|quoted|bound|rejected
  payload             jsonb,
  created_at          timestamp NOT NULL DEFAULT now(),
  updated_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS diaspora_events_partner_ref_uniq ON diaspora_remittance_events (partner_code, event_ref);
CREATE INDEX IF NOT EXISTS diaspora_events_beneficiary_idx ON diaspora_remittance_events (beneficiary_customer_id);

-- 3. Rung-0 embedded trial cover (free 90-day, partner-funded, auto-convert).
CREATE TABLE IF NOT EXISTS trial_covers (
  id                  serial PRIMARY KEY,
  partner_product_id  integer NOT NULL,
  customer_id         integer NOT NULL,
  device_imei         varchar(32),
  trial_days          integer NOT NULL DEFAULT 90,
  partner_funded_kobo bigint NOT NULL,
  conversion_premium_kobo bigint,
  status              varchar(24) NOT NULL DEFAULT 'active', -- active|converted|expired|claimed
  starts_at           timestamp NOT NULL DEFAULT now(),
  ends_at             timestamp NOT NULL,
  converted_policy_id integer,
  metadata            jsonb,
  created_at          timestamp NOT NULL DEFAULT now(),
  updated_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS trial_covers_device_uniq ON trial_covers (device_imei) WHERE device_imei IS NOT NULL;
CREATE INDEX IF NOT EXISTS trial_covers_expiry_idx ON trial_covers (status, ends_at) WHERE status = 'active';

-- 4+5. Repair/provider network with agreed parts pricing + audit trail.
CREATE TABLE IF NOT EXISTS repair_providers (
  id                  serial PRIMARY KEY,
  name                varchar(255) NOT NULL,
  partner_code        varchar(64) NOT NULL,
  category            varchar(32) NOT NULL, -- device|motor|medical
  state               varchar(64),
  agreed_parts_pricing jsonb NOT NULL DEFAULT '{}', -- {partCode: priceKobo}
  agreed_turnaround_hours integer,
  is_accredited       boolean NOT NULL DEFAULT true,
  created_at          timestamp NOT NULL DEFAULT now(),
  updated_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS repair_providers_code_uniq ON repair_providers (partner_code);

CREATE TABLE IF NOT EXISTS repair_network_audits (
  id                  serial PRIMARY KEY,
  provider_id         integer NOT NULL REFERENCES repair_providers(id),
  claim_id            integer,
  quoted_amount_kobo  bigint NOT NULL,
  schedule_amount_kobo bigint NOT NULL,
  variance_pct        numeric(8,4) NOT NULL,
  audit_type          varchar(24) NOT NULL DEFAULT 'claim_quote', -- claim_quote|mystery_shop
  created_at          timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS repair_audits_provider_idx ON repair_network_audits (provider_id, created_at);

-- 6+7. Group/association schemes: one invoice, one member register, dues-cycle
--      collection, one claims contact.
CREATE TABLE IF NOT EXISTS association_schemes (
  id                  serial PRIMARY KEY,
  association_name    varchar(255) NOT NULL,
  association_type    varchar(32) NOT NULL, -- market|transport|cooperative|faith|campus
  state               varchar(64),
  product_code        varchar(64) NOT NULL,
  premium_per_member_kobo bigint NOT NULL,
  collection_cadence  varchar(16) NOT NULL DEFAULT 'monthly', -- weekly|monthly|with_dues
  claims_contact_name  varchar(255),
  claims_contact_phone varchar(32),
  master_policy_id    integer,
  metadata            jsonb,
  status              varchar(16) NOT NULL DEFAULT 'active',
  created_at          timestamp NOT NULL DEFAULT now(),
  updated_at          timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS association_scheme_members (
  id                  serial PRIMARY KEY,
  scheme_id           integer NOT NULL REFERENCES association_schemes(id),
  customer_id         integer NOT NULL,
  member_ref          varchar(64),
  enrolled_at         timestamp NOT NULL DEFAULT now(),
  status              varchar(16) NOT NULL DEFAULT 'active'
);
CREATE UNIQUE INDEX IF NOT EXISTS association_scheme_members_uniq ON association_scheme_members (scheme_id, customer_id);

-- 8. Partner concentration cap alerts (25% of new business per partner).
CREATE TABLE IF NOT EXISTS partner_concentration_alerts (
  id                  serial PRIMARY KEY,
  partner_code        varchar(64) NOT NULL,
  window_start        date NOT NULL,
  window_end          date NOT NULL,
  partner_share_pct   numeric(8,4) NOT NULL,
  partner_policies    integer NOT NULL,
  total_policies      integer NOT NULL,
  action              varchar(24) NOT NULL, -- warned|referred
  created_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS partner_conc_uniq ON partner_concentration_alerts (partner_code, window_end);

-- 9. Parametric trigger events (weather/flood feed -> auto claim intent).
CREATE TABLE IF NOT EXISTS parametric_trigger_events (
  id                  serial PRIMARY KEY,
  trigger_code        varchar(64) NOT NULL, -- e.g. flood_lagos_cluster_7
  feed_ref            varchar(128) NOT NULL, -- upstream observation id
  observed_value      numeric(18,4) NOT NULL,
  threshold_value     numeric(18,4) NOT NULL,
  cluster_code        varchar(64) NOT NULL,
  claims_created      integer NOT NULL DEFAULT 0,
  payload             jsonb,
  created_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS parametric_events_ref_uniq ON parametric_trigger_events (trigger_code, feed_ref);

-- 10. IFRS 17 run persistence (measurement snapshots reproducible 12 months).
CREATE TABLE IF NOT EXISTS ifrs17_run_snapshots (
  id                  serial PRIMARY KEY,
  run_ref             varchar(64) NOT NULL,
  period_end          date NOT NULL,
  measurement_model   varchar(16) NOT NULL DEFAULT 'PAA',
  lrc_kobo            bigint,
  lic_kobo            bigint,
  risk_adjustment_kobo bigint,
  csm_kobo            bigint,
  inputs_hash         varchar(64) NOT NULL,
  payload             jsonb NOT NULL,
  created_at          timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ifrs17_run_ref_uniq ON ifrs17_run_snapshots (run_ref, period_end);
