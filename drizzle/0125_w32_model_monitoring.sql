-- 2026-12-03 W32: Continuous-improvement / learning layer foundation.
-- Additive only — no table drops or renames.
-- New tables: model_drift_alerts, model_performance_snapshots, llm_feedback,
--   claim_stp_decisions, config_version_history (+5 => gate 384 -> 389).
-- Extended: act_model_registry (+evaluation_report_uri, +fairness_audit_uri,
--   +psi_score, +shadow_metrics) for the evaluation-harness output.
-- Extended: act_model_type enum (+churn, +cv_damage, +llm_prompt) for the
--   J26/J28/J27 candidate artefacts.

-- Enum extension first (idempotent).
ALTER TYPE act_model_type ADD VALUE IF NOT EXISTS 'churn';
ALTER TYPE act_model_type ADD VALUE IF NOT EXISTS 'cv_damage';
ALTER TYPE act_model_type ADD VALUE IF NOT EXISTS 'llm_prompt';

-- ═══════════════════════════════════════════════════════════════════════════════
-- Drift alerts raised by the daily model drift detector (PSI / performance
-- decay / fairness). Fairness violations drive status='auto_rolled_back'.
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS model_drift_alerts (
    id                SERIAL PRIMARY KEY,
    model_registry_id INTEGER NOT NULL REFERENCES act_model_registry(id),
    drift_type        VARCHAR(32) NOT NULL,        -- psi | performance_decay | fairness
    severity          VARCHAR(16) NOT NULL,        -- info | warning | critical
    metric_value      NUMERIC(18,8) NOT NULL,
    threshold         NUMERIC(18,8) NOT NULL,
    status            VARCHAR(24) NOT NULL DEFAULT 'open', -- open | resolved | auto_rolled_back
    details           JSONB,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mda_model_idx ON model_drift_alerts(model_registry_id);
CREATE INDEX IF NOT EXISTS mda_open_idx ON model_drift_alerts(created_at) WHERE status = 'open';

-- ═══════════════════════════════════════════════════════════════════════════════
-- Periodic actual-vs-expected performance snapshots per registered model.
-- Written by refit/evaluation jobs and the drift detector.
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS model_performance_snapshots (
    id                SERIAL PRIMARY KEY,
    model_registry_id INTEGER NOT NULL REFERENCES act_model_registry(id),
    period_start      TIMESTAMPTZ NOT NULL,
    period_end        TIMESTAMPTZ NOT NULL,
    metric_name       VARCHAR(64) NOT NULL,        -- e.g. loss_ratio, roc_auc, stp_rate
    actual_value      NUMERIC(18,8) NOT NULL,
    expected_value    NUMERIC(18,8),
    sample_size       INTEGER NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS mps_model_metric_idx ON model_performance_snapshots(model_registry_id, metric_name, period_end);

-- ═══════════════════════════════════════════════════════════════════════════════
-- LLM quality feedback (thumbs + outcome join) for the J27 quality loop.
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS llm_feedback (
    id            SERIAL PRIMARY KEY,
    session_id    VARCHAR(128) NOT NULL,
    prompt_type   VARCHAR(64) NOT NULL,
    response_hash VARCHAR(64) NOT NULL,            -- sha256 of the response text (no PII)
    thumbs        INTEGER NOT NULL,                -- 1 (up) | -1 (down)
    outcome_followed BOOLEAN,                      -- filled later when the advice outcome is known
    user_id       INTEGER,
    tenant_id     INTEGER,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT llm_feedback_thumbs_chk CHECK (thumbs IN (-1, 1))
);
CREATE INDEX IF NOT EXISTS llm_feedback_session_idx ON llm_feedback(session_id);
CREATE INDEX IF NOT EXISTS llm_feedback_prompt_idx ON llm_feedback(prompt_type, created_at);

-- ═══════════════════════════════════════════════════════════════════════════════
-- Persisted STP routing decision per claim (resolved tier + fraud score at
-- decision time). Required for the J24 STP analytics loop.
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS claim_stp_decisions (
    id             SERIAL PRIMARY KEY,
    claim_id       INTEGER NOT NULL,
    product_id     INTEGER,
    route          VARCHAR(16) NOT NULL,           -- auto | staff_queue
    tier_config_id INTEGER,                        -- resolved claim_stp_tiers.id (null when no tier matched)
    fraud_score    NUMERIC(8,5),
    claimed_amount NUMERIC(18,2) NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS csd_claim_idx ON claim_stp_decisions(claim_id);
CREATE INDEX IF NOT EXISTS csd_tier_idx ON claim_stp_decisions(tier_config_id, created_at);

-- ═══════════════════════════════════════════════════════════════════════════════
-- Version history for system_config keys that control money/decisions
-- (fraud thresholds, STP tiers). Rollback = restore prior version row.
-- ═══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS config_version_history (
    id          SERIAL PRIMARY KEY,
    config_key  VARCHAR(255) NOT NULL,
    value       TEXT NOT NULL,
    changed_by  INTEGER,
    change_reason TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS cvh_key_idx ON config_version_history(config_key, created_at);

-- ═══════════════════════════════════════════════════════════════════════════════
-- act_model_registry: evaluation-harness output columns (W32 change #10).
-- ═══════════════════════════════════════════════════════════════════════════════
ALTER TABLE act_model_registry ADD COLUMN IF NOT EXISTS evaluation_report_uri VARCHAR(512);
ALTER TABLE act_model_registry ADD COLUMN IF NOT EXISTS fairness_audit_uri VARCHAR(512);
ALTER TABLE act_model_registry ADD COLUMN IF NOT EXISTS psi_score NUMERIC(10,6);
ALTER TABLE act_model_registry ADD COLUMN IF NOT EXISTS shadow_metrics JSONB;
