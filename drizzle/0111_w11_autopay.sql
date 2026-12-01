-- W11 (2026-12-02): Automatic premium payment mandates + auto-debit dunning engine.
-- member_payment_mandates: one active mandate per policy (UNIQUE partial index).
-- autopay_debits: idempotent per premium (UNIQUE premium_id), retry schedule +1/+3/+7d.

CREATE TYPE mandate_status AS ENUM ('active', 'paused', 'cancelled');
CREATE TYPE debit_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE member_payment_mandates (
  id serial PRIMARY KEY,
  tenant_id varchar(64),
  customer_id integer NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  policy_id integer NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  paystack_authorization_code varchar(128) NOT NULL,
  card_last4 varchar(4),
  card_type varchar(32),
  bank_name varchar(128),
  status mandate_status NOT NULL DEFAULT 'active',
  consent_at timestamp NOT NULL,
  consent_ip varchar(64),
  consent_version varchar(32) NOT NULL,
  cancelled_at timestamp,
  cancel_reason text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

-- One active mandate per policy (partial unique index).
CREATE UNIQUE INDEX mpd_active_policy_unique
  ON member_payment_mandates (policy_id)
  WHERE status = 'active';

CREATE INDEX mpd_customer_idx ON member_payment_mandates (customer_id);
CREATE INDEX mpd_policy_idx ON member_payment_mandates (policy_id);
CREATE INDEX mpd_status_idx ON member_payment_mandates (status);

CREATE TABLE autopay_debits (
  id serial PRIMARY KEY,
  tenant_id varchar(64),
  mandate_id integer NOT NULL REFERENCES member_payment_mandates(id) ON DELETE CASCADE,
  premium_id integer NOT NULL UNIQUE REFERENCES premiums(id) ON DELETE CASCADE,
  amount_kobo bigint NOT NULL,
  status debit_status NOT NULL DEFAULT 'pending',
  gateway_reference varchar(128) UNIQUE,
  failure_code varchar(64),
  failure_message text,
  attempt_no integer NOT NULL DEFAULT 1,
  next_retry_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX apd_mandate_idx ON autopay_debits (mandate_id);
CREATE INDEX apd_premium_idx ON autopay_debits (premium_id);
CREATE INDEX apd_status_idx ON autopay_debits (status);
CREATE INDEX apd_next_retry_idx ON autopay_debits (next_retry_at)
  WHERE status = 'failed';
