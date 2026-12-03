-- 2026-12-06 W31: Lakehouse incremental materialization + schema registry + Temporal orchestration
-- Additive only — no table drops or renames.
-- 2026-12-06 W31-rev1: consolidated from two competing 0124 migrations into one canonical schema.
-- lakehouse_dlq schema matches drizzle/schema.ts (error_msg TEXT nullable, resolved_at TIMESTAMPTZ).

-- ═══════════════════════════════════════════════════════════════════════════════
-- Schema registry for bronze/silver/gold table schemas
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS lakehouse_schema_registry (
    id            SERIAL PRIMARY KEY,
    subject       VARCHAR(256) NOT NULL,
    version       INTEGER NOT NULL,
    schema_type   VARCHAR(16) NOT NULL,
    schema_json   JSONB NOT NULL,
    compatibility VARCHAR(16) NOT NULL DEFAULT 'BACKWARD',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (subject, version)
);
CREATE INDEX IF NOT EXISTS lakehouse_schema_subject_idx ON lakehouse_schema_registry(subject);
CREATE INDEX IF NOT EXISTS lakehouse_schema_version_idx ON lakehouse_schema_registry(subject, version);

-- ═══════════════════════════════════════════════════════════════════════════════
-- DLQ for failed lakehouse jobs (consumed by Temporal workflow)
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS lakehouse_dlq (
    id            SERIAL PRIMARY KEY,
    job_name      VARCHAR(128) NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}',
    error_msg     TEXT,
    retry_count   INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS lakehouse_dlq_job_idx ON lakehouse_dlq(job_name);
CREATE INDEX IF NOT EXISTS lakehouse_dlq_created_idx ON lakehouse_dlq(created_at) WHERE resolved_at IS NULL;

-- ═══════════════════════════════════════════════════════════════════════════════
-- Temporal workflow execution tracking for lakehouse
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS lakehouse_workflow_runs (
    id            SERIAL PRIMARY KEY,
    workflow_id   VARCHAR(256) NOT NULL UNIQUE,
    run_id        VARCHAR(256),
    triggered_by  VARCHAR(32) NOT NULL,
    status        VARCHAR(32) NOT NULL DEFAULT 'running',
    phases        JSONB NOT NULL DEFAULT '[]',
    total_rows    BIGINT NOT NULL DEFAULT 0,
    duration_ms   INTEGER,
    error_msg     TEXT,
    started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS lakehouse_wfrun_status_idx ON lakehouse_workflow_runs(status);
CREATE INDEX IF NOT EXISTS lakehouse_wfrun_started_idx ON lakehouse_workflow_runs(started_at);

-- ═══════════════════════════════════════════════════════════════════════════════
-- Metrics table for lakehouse observability (Prometheus fallback)
-- ═══════════════════════════════════════════════════════════════════════════════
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

-- ═══════════════════════════════════════════════════════════════════════════════
-- Query audit log for data-lakehouse API
-- ═══════════════════════════════════════════════════════════════════════════════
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

-- ═══════════════════════════════════════════════════════════════════════════════
-- Customer feedback table for satisfaction metrics
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS customer_feedback (
    id              SERIAL PRIMARY KEY,
    customer_id     INTEGER NOT NULL,
    rating          INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS customer_feedback_customer_idx ON customer_feedback(customer_id);
CREATE INDEX IF NOT EXISTS customer_feedback_created_idx ON customer_feedback(created_at);

-- ═══════════════════════════════════════════════════════════════════════════════
-- Seed default bronze event schema
-- ═══════════════════════════════════════════════════════════════════════════════
INSERT INTO lakehouse_schema_registry (subject, version, schema_type, schema_json, compatibility)
VALUES (
    'bronze.events',
    1,
    'json',
    '{
        "type": "object",
        "required": ["event_id", "event_type", "timestamp", "payload"],
        "properties": {
            "event_id": {"type": "string"},
            "event_type": {"type": "string"},
            "timestamp": {"type": "string"},
            "payload": {"type": "object"},
            "tenant_id": {"type": "string"},
            "source": {"type": "string"}
        }
    }'::jsonb,
    'BACKWARD'
)
ON CONFLICT (subject, version) DO NOTHING;
