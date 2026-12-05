-- 0131_w46_support_intake.sql — 2026-12-05 (W46): omnichannel support intake
-- dedupe ledger. Every inbound WhatsApp/SMS/voice/USSD/web support event
-- carries the provider's own idempotency key (message id / call sid); the
-- (channel, external_ref) unique index makes provider webhook retries
-- idempotent — 23505 = replay of the ORIGINAL ticket, never a duplicate.

CREATE TABLE IF NOT EXISTS support_intake_events (
  id            serial PRIMARY KEY,
  channel       varchar(16)  NOT NULL,
  external_ref  varchar(128) NOT NULL,
  dedupe_ref    varchar(160) NOT NULL,
  phone         varchar(32)  NOT NULL,
  sender_name   varchar(128),
  content       text         NOT NULL,
  session_id    integer      NOT NULL,
  status        varchar(16)  NOT NULL DEFAULT 'received',
  created_at    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT uq_support_intake_channel_ref UNIQUE (channel, external_ref)
);

CREATE INDEX IF NOT EXISTS sie_session_idx  ON support_intake_events (session_id);
CREATE INDEX IF NOT EXISTS sie_phone_idx    ON support_intake_events (phone, created_at);
CREATE INDEX IF NOT EXISTS sie_channel_idx  ON support_intake_events (channel, created_at);
