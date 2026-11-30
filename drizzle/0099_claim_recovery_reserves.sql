-- 0099_claim_recovery_reserves.sql
-- 2026-11-30 (W3-A, bizrules-audit items 1/14): subrogation, salvage and
-- RBNS (Reported But Not Settled) case reserves. The audit found NO
-- recovery flow after claim payout and no reserve adequacy tracking.
-- Append-only design: reserves are an immutable history (latest row wins);
-- recoveries carry a status lifecycle (recorded → pursuing → recovered /
-- written_off) with only status/updated_at mutable.
--
-- Rollback: DROP TABLE IF EXISTS claim_recoveries; DROP TABLE IF EXISTS claim_reserves;

CREATE TABLE IF NOT EXISTS claim_recoveries (
  id serial PRIMARY KEY,
  claim_id integer NOT NULL,
  policy_id integer NOT NULL,
  recovery_type varchar(16) NOT NULL CHECK (recovery_type IN ('subrogation', 'salvage')),
  amount numeric(18, 2) NOT NULL,
  currency varchar(3) NOT NULL DEFAULT 'NGN',
  status varchar(16) NOT NULL DEFAULT 'recorded'
    CHECK (status IN ('recorded', 'pursuing', 'recovered', 'written_off')),
  third_party text,
  notes text,
  recorded_by integer,
  tb_ref varchar(64),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_recoveries_claim_idx ON claim_recoveries (claim_id);
CREATE INDEX IF NOT EXISTS claim_recoveries_policy_idx ON claim_recoveries (policy_id);

CREATE TABLE IF NOT EXISTS claim_reserves (
  id serial PRIMARY KEY,
  claim_id integer NOT NULL,
  reserve_amount numeric(18, 2) NOT NULL,
  reserve_type varchar(16) NOT NULL DEFAULT 'rbns'
    CHECK (reserve_type IN ('rbns', 'ibnr')),
  reason text,
  set_by integer,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_reserves_claim_idx ON claim_reserves (claim_id);
