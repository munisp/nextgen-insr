-- W21 (2026-12-03): Transactional outbox table.
-- GAP CLOSURE: drizzle/schema.enhancements.ts:375-397 defined outboxMessages and
-- the Go relay (outbox-relay-go/main.go) + TS fallback worker
-- (server/lib/drizzlePerformance.ts:575-630) both read/write outbox_messages,
-- but NO migration created the table. W21 wires money paths to enqueue
-- outbox events inside the state transaction, so the table must exist.
-- Idempotent: safe to re-run on databases that already have the objects.
DO $$ BEGIN
  CREATE TYPE outbox_status AS ENUM ('pending', 'processing', 'sent', 'failed', 'dead_letter');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS outbox_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_id varchar(255) NOT NULL,
  aggregate_type varchar(100) NOT NULL,
  event_type varchar(200) NOT NULL,
  topic varchar(255) NOT NULL,
  payload jsonb NOT NULL,
  headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  status outbox_status NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  next_retry_at timestamp,
  last_error text,
  processed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  expires_at timestamp,
  CONSTRAINT outbox_attempts_valid CHECK (attempts >= 0 AND attempts <= max_attempts),
  CONSTRAINT outbox_max_attempts_positive CHECK (max_attempts > 0)
);

CREATE INDEX IF NOT EXISTS outbox_status_idx ON outbox_messages (status, next_retry_at);
CREATE INDEX IF NOT EXISTS outbox_aggregate_idx ON outbox_messages (aggregate_id, aggregate_type);
CREATE INDEX IF NOT EXISTS outbox_topic_idx ON outbox_messages (topic);
