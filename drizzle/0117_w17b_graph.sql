-- drizzle/0117_w17b_graph.sql
-- 2026-12-02 W17-B: Graph Intelligence wave tables
--   - model_inventory (governance spec §06)
--   - kgqa_audit (EPR-KGQA query log)

-- Model Inventory (additive — spec §06 governance)
CREATE TABLE IF NOT EXISTS model_inventory (
    id SERIAL PRIMARY KEY,
    name VARCHAR(128) NOT NULL,
    owner VARCHAR(128) NOT NULL,
    purpose TEXT NOT NULL,
    version VARCHAR(64) NOT NULL,
    validation_report_ref VARCHAR(512),
    validated_by_independent BOOLEAN NOT NULL DEFAULT FALSE,
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
    UNIQUE(name, version)
);

CREATE INDEX IF NOT EXISTS idx_model_inventory_name ON model_inventory(name);
CREATE INDEX IF NOT EXISTS idx_model_inventory_approved ON model_inventory(approved_at) WHERE approved_at IS NOT NULL;

-- KGQA Audit Log (feeds feature ideas for GNN training)
CREATE TABLE IF NOT EXISTS kgqa_audit (
    id SERIAL PRIMARY KEY,
    question TEXT NOT NULL,
    generated_cypher TEXT,
    row_count INTEGER,
    latency_ms NUMERIC,
    model_version TEXT,
    tenant_id TEXT,
    error TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kgqa_audit_tenant ON kgqa_audit(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_kgqa_audit_created ON kgqa_audit(created_at);
