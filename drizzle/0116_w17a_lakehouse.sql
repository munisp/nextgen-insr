-- 2026-12-02 W17-A: Lakehouse + Indexing wave
-- Additive only — no table drops or renames.

CREATE TABLE IF NOT EXISTS lakehouse_checkpoints (
    id          SERIAL PRIMARY KEY,
    job_name    VARCHAR(128) NOT NULL,
    table_name  VARCHAR(128) NOT NULL,
    checkpoint  TIMESTAMPTZ NOT NULL,
    row_count   BIGINT NOT NULL DEFAULT 0,
    run_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    duration_ms INTEGER,
    success     BOOLEAN NOT NULL DEFAULT false,
    error_msg   TEXT,
    UNIQUE (job_name, table_name)
);
CREATE INDEX IF NOT EXISTS lakehouse_checkpoints_job_idx ON lakehouse_checkpoints(job_name);
CREATE INDEX IF NOT EXISTS lakehouse_checkpoints_run_idx ON lakehouse_checkpoints(run_at);

CREATE TABLE IF NOT EXISTS gold_freshness (
    id           SERIAL PRIMARY KEY,
    table_name   VARCHAR(128) NOT NULL UNIQUE,
    last_run     TIMESTAMPTZ,
    row_count    BIGINT NOT NULL DEFAULT 0,
    owner        VARCHAR(128) NOT NULL,
    sla_hours    INTEGER NOT NULL DEFAULT 24,
    stale        BOOLEAN NOT NULL DEFAULT false,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gold_freshness_stale_idx ON gold_freshness(stale);

-- 2026-12-02 W17-A: renamed from dashboard_metrics — W14 owns the spec-weekly
-- public dashboard_metrics (migration 0112); this is the lakehouse daily-grain
-- gold table. Both tables coexist; W14's is the public-facing snapshot.
INSERT INTO gold_freshness (table_name, owner, sla_hours)
VALUES
    ('gold.loss_ratio_mart', 'actuarial-team', 24),
    ('gold.claims_kpi', 'claims-ops', 24),
    ('gold.lakehouse_gold_dashboard', 'data-platform', 24),
    ('gold.freshness_metadata', 'data-platform', 1)
ON CONFLICT (table_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS lakehouse_gold_dashboard (
    id              SERIAL PRIMARY KEY,
    metric_date     DATE NOT NULL UNIQUE,
    d1_received     BIGINT NOT NULL DEFAULT 0,
    d2_paid_count   BIGINT NOT NULL DEFAULT 0,
    d3_paid_value   NUMERIC(18,2) NOT NULL DEFAULT 0,
    d4_median_days  NUMERIC(8,2),
    d5_inside_48h_pct NUMERIC(5,2),
    d6_open_30d_count BIGINT NOT NULL DEFAULT 0,
    d6_open_30d_value NUMERIC(18,2) NOT NULL DEFAULT 0,
    gross_loss_ratio NUMERIC(8,4),
    net_loss_ratio   NUMERIC(8,4),
    sample_size_flag BOOLEAN NOT NULL DEFAULT false,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS lakehouse_gold_dashboard_date_idx ON lakehouse_gold_dashboard(metric_date);

CREATE TABLE IF NOT EXISTS lakehouse_sync_staging (
    id              SERIAL PRIMARY KEY,
    target_table    VARCHAR(128) NOT NULL,
    sync_batch_id   UUID NOT NULL DEFAULT gen_random_uuid(),
    payload         JSONB NOT NULL DEFAULT '{}',
    synced_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (target_table, sync_batch_id)
);
CREATE INDEX IF NOT EXISTS lakehouse_sync_staging_table_idx ON lakehouse_sync_staging(target_table);

-- ═══════════════════════════════════════════════════════════════════════════════
-- Document embeddings (pgvector target for indexing pipeline)
-- 2026-12-02 W17-A: conditional-honest schema.
--   • If pgvector extension is present: embedding column = vector(384),
--     ivfflat index created for cosine similarity.
--   • If pgvector is absent: embedding column = REAL[], no ivfflat index.
-- The drizzle ORM entry uses jsonb as the portable fallback type;
-- the Python pipeline writes REAL[] / vector values as a list.
-- ═══════════════════════════════════════════════════════════════════════════════

DO $$
DECLARE
    pgvector_available BOOLEAN := FALSE;
BEGIN
    SELECT EXISTS(
        SELECT 1 FROM pg_available_extensions WHERE name = 'vector'
    ) INTO pgvector_available;

    IF pgvector_available THEN
        CREATE EXTENSION IF NOT EXISTS vector;

        CREATE TABLE IF NOT EXISTS doc_embeddings (
            id            SERIAL PRIMARY KEY,
            source_table  VARCHAR(64) NOT NULL,
            source_id     INTEGER NOT NULL,
            chunk_index   INTEGER NOT NULL DEFAULT 0,
            chunk_text    TEXT NOT NULL,
            embedding     vector(384) NOT NULL,
            model_name    VARCHAR(64) NOT NULL DEFAULT 'sentence-transformers/all-MiniLM-L6-v2',
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (source_table, source_id, chunk_index)
        );
        CREATE INDEX IF NOT EXISTS doc_embeddings_source_idx ON doc_embeddings(source_table, source_id);
        CREATE INDEX IF NOT EXISTS doc_embeddings_vector_idx
            ON doc_embeddings USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

        RAISE NOTICE 'pgvector present — doc_embeddings uses vector(384) + ivfflat index (2026-12-02 W17-A)';
    ELSE
        CREATE TABLE IF NOT EXISTS doc_embeddings (
            id            SERIAL PRIMARY KEY,
            source_table  VARCHAR(64) NOT NULL,
            source_id     INTEGER NOT NULL,
            chunk_index   INTEGER NOT NULL DEFAULT 0,
            chunk_text    TEXT NOT NULL,
            embedding     REAL[] NOT NULL,
            model_name    VARCHAR(64) NOT NULL DEFAULT 'sentence-transformers/all-MiniLM-L6-v2',
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (source_table, source_id, chunk_index)
        );
        CREATE INDEX IF NOT EXISTS doc_embeddings_source_idx ON doc_embeddings(source_table, source_id);

        RAISE NOTICE 'pgvector absent — doc_embeddings uses REAL[] fallback, no vector index (2026-12-02 W17-A)';
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS kg_entity_staging (
    id            SERIAL PRIMARY KEY,
    source_table  VARCHAR(64) NOT NULL,
    source_id     INTEGER NOT NULL,
    entity_type   VARCHAR(32) NOT NULL,
    entity_value  VARCHAR(256) NOT NULL,
    confidence    NUMERIC(4,3) NOT NULL DEFAULT 1.0,
    extracted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    loaded_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS kg_entity_staging_type_idx ON kg_entity_staging(entity_type);
CREATE INDEX IF NOT EXISTS kg_entity_staging_loaded_idx ON kg_entity_staging(loaded_at) WHERE loaded_at IS NULL;
