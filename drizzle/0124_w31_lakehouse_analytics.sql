-- drizzle/0124_w31_lakehouse_analytics.sql
-- 2026-12-03 W31: Lakehouse + Advanced Analytics gap closure
-- Additive only — idempotent guards on every statement.

-- Dead-letter queue for Temporal lakehouse workflow failures
CREATE TABLE IF NOT EXISTS lakehouse_dlq (
    id              SERIAL PRIMARY KEY,
    job_name        VARCHAR(128) NOT NULL,
    payload         JSONB NOT NULL DEFAULT '{}',
    error_msg       TEXT,
    retry_count     INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS lakehouse_dlq_job_idx ON lakehouse_dlq(job_name);
CREATE INDEX IF NOT EXISTS lakehouse_dlq_created_idx ON lakehouse_dlq(created_at) WHERE resolved_at IS NULL;

-- Metrics table for lakehouse observability (Prometheus fallback)
CREATE TABLE IF NOT EXISTS lakehouse_metrics (
    id              SERIAL PRIMARY KEY,
    job_name        VARCHAR(128) NOT NULL,
    rows_processed  BIGINT,
    duration_ms     INTEGER,
    success         BOOLEAN,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS lakehouse_metrics_job_idx ON lakehouse_metrics(job_name);
CREATE INDEX IF NOT EXISTS lakehouse_metrics_recorded_idx ON lakehouse_metrics(recorded_at);

-- Query audit log for data-lakehouse API
CREATE TABLE IF NOT EXISTS lakehouse_query_log (
    id              SERIAL PRIMARY KEY,
    dataset         VARCHAR(64) NOT NULL,
    query_hash      VARCHAR(64),
    row_count       INTEGER,
    latency_ms      INTEGER,
    queried_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS lakehouse_query_log_dataset_idx ON lakehouse_query_log(dataset);
CREATE INDEX IF NOT EXISTS lakehouse_query_log_queried_idx ON lakehouse_query_log(queried_at);

-- Customer feedback table for satisfaction metrics (if absent)
CREATE TABLE IF NOT EXISTS customer_feedback (
    id              SERIAL PRIMARY KEY,
    customer_id     INTEGER NOT NULL,
    rating          INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS customer_feedback_customer_idx ON customer_feedback(customer_id);
CREATE INDEX IF NOT EXISTS customer_feedback_created_idx ON customer_feedback(created_at);
