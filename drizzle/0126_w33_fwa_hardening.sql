-- 0126_w33_fwa_hardening.sql — 2026-12-04 (W33)
-- FWA "make-it-impossible" controls: pre-bind verification audit,
-- agent velocity anomaly alerts, product opportunity miner reports.

CREATE TABLE IF NOT EXISTS pre_bind_verifications (
  id serial PRIMARY KEY,
  customer_id integer NOT NULL,
  product_id integer,
  coverage_type varchar(32) NOT NULL,
  verification_type varchar(8),
  status varchar(32),
  decision varchar(16) NOT NULL,
  reason text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS pbv_customer_idx ON pre_bind_verifications (customer_id, created_at);
CREATE INDEX IF NOT EXISTS pbv_decision_idx ON pre_bind_verifications (decision, created_at);

CREATE TABLE IF NOT EXISTS agent_velocity_alerts (
  id serial PRIMARY KEY,
  agent_id integer NOT NULL,
  alert_type varchar(48) NOT NULL,
  window_minutes integer NOT NULL,
  observed_value numeric NOT NULL,
  threshold_value numeric NOT NULL,
  auto_suspended boolean NOT NULL DEFAULT false,
  status varchar(16) NOT NULL DEFAULT 'open',
  created_at timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS ava_agent_idx ON agent_velocity_alerts (agent_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS ava_open_one_per_type_idx
  ON agent_velocity_alerts (agent_id, alert_type) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS product_opportunity_reports (
  id serial PRIMARY KEY,
  report_uri varchar(512) NOT NULL,
  window_days integer NOT NULL,
  recommendation_count integer NOT NULL,
  top_recommendation text,
  created_at timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS por_created_idx ON product_opportunity_reports (created_at);
