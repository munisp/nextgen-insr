-- 2026-12-01 (W9-B): IFRS17 run persistence, reinsurance treaty/cession CRUD,
-- and claim document-fraud verdicts. Migration owned by W9-B; W9-C does NOT
-- touch schema.ts — any shared-file edit beyond the W9-B tail append must be
-- coordinated with the lead.

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. IFRS17 run persistence
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE act_ifrs17_runs (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER REFERENCES tenants(id),
  cohort_id VARCHAR(64),
  measurement_model VARCHAR(8) NOT NULL CHECK (measurement_model IN ('GMM','PAA','VFA')),
  input JSONB NOT NULL DEFAULT '{}',
  result JSONB,
  status VARCHAR(16) NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','failed')),
  error TEXT,
  created_by INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ifrs17_runs_tenant ON act_ifrs17_runs(tenant_id);
CREATE INDEX idx_ifrs17_runs_status ON act_ifrs17_runs(status);
CREATE INDEX idx_ifrs17_runs_created ON act_ifrs17_runs(created_at DESC);

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. Reinsurance treaties
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE ri_treaties (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  reinsurer_name VARCHAR(256) NOT NULL,
  treaty_type VARCHAR(16) NOT NULL CHECK (treaty_type IN ('quota_share','surplus','xlol','facultative')),
  cession_pct NUMERIC(5,2) NOT NULL CHECK (cession_pct > 0 AND cession_pct <= 100),
  cession_limit_kobo BIGINT CHECK (cession_limit_kobo >= 0),
  effective_from DATE NOT NULL,
  effective_to DATE,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_by INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ri_treaties_tenant ON ri_treaties(tenant_id);
CREATE INDEX idx_ri_treaties_status ON ri_treaties(status);
CREATE INDEX idx_ri_treaties_effective ON ri_treaties(effective_from, effective_to);

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. Reinsurance cessions
-- ═══════════════════════════════════════════════════════════════════════════
-- Exact-kobo: ceded_kobo + retained_kobo === premium_kobo BY CONSTRUCTION.
-- The CHECK enforces the invariant at the database level (W3-B convention).
CREATE TABLE ri_cessions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  treaty_id INTEGER NOT NULL REFERENCES ri_treaties(id),
  policy_id INTEGER NOT NULL,
  premium_kobo BIGINT NOT NULL CHECK (premium_kobo >= 0),
  ceded_kobo BIGINT NOT NULL CHECK (ceded_kobo >= 0),
  retained_kobo BIGINT NOT NULL CHECK (retained_kobo >= 0),
  CONSTRAINT ck_ceded_retained_eq_premium CHECK (ceded_kobo + retained_kobo = premium_kobo),
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed')),
  created_by INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ri_cessions_tenant ON ri_cessions(tenant_id);
CREATE INDEX idx_ri_cessions_treaty ON ri_cessions(treaty_id);
CREATE INDEX idx_ri_cessions_policy ON ri_cessions(policy_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. Claim document-fraud verdicts
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE claim_document_fraud_verdicts (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  claim_id INTEGER NOT NULL,
  document_ref VARCHAR(512) NOT NULL,
  verdict JSONB NOT NULL DEFAULT '{}',
  is_suspect BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_doc_fraud_claim ON claim_document_fraud_verdicts(claim_id);
CREATE INDEX idx_doc_fraud_tenant ON claim_document_fraud_verdicts(tenant_id);
CREATE INDEX idx_doc_fraud_suspect ON claim_document_fraud_verdicts(is_suspect) WHERE is_suspect = TRUE;
