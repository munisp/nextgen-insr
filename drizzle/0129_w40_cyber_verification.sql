-- 2026-12-04 (W40): cyber verification layer.
-- Passive external attack-surface scans attached to cyber risk assessments.
-- The questionnaire (cyber_risk_assessments) is self-reported; this table
-- holds the MEASURED posture so self-report can be contradicted by evidence.
CREATE TABLE IF NOT EXISTS cyber_surface_scans (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  assessment_id INTEGER NOT NULL REFERENCES cyber_risk_assessments(id),
  domain VARCHAR(253) NOT NULL,
  -- completed = every check measured; partial = some checks errored
  -- (errors recorded per-check, never silently scored); failed = the
  -- domain could not be measured at all (fail-loud).
  status VARCHAR(16) NOT NULL,
  -- 0-100, higher = better posture (matches the questionnaire convention).
  measured_score NUMERIC(6,2),
  -- Per-check detail: [{check, status: pass|fail|error, points, maxPoints, detail}]
  checks JSONB NOT NULL,
  -- Objective contradictions between questionnaire answers and measurement:
  -- [{questionId, claimed, measured, severity}]
  contradictions JSONB NOT NULL DEFAULT '[]'::jsonb,
  scanner_version VARCHAR(32) NOT NULL,
  scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS css_assessment_idx ON cyber_surface_scans (assessment_id, scanned_at DESC);
CREATE INDEX IF NOT EXISTS css_tenant_domain_idx ON cyber_surface_scans (tenant_id, domain);
