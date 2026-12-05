-- 2026-12-05 (W50): media_evidence_embeddings — stored audio/video evidence
-- embeddings for duplicate-evidence detection and cross-modal consistency
-- scoring. Embeddings come ONLY from the real embedding service (W50
-- media-evidence-mjepa, fail-closed when unconfigured).

CREATE TABLE IF NOT EXISTS media_evidence_embeddings (
  id serial PRIMARY KEY,
  claim_id integer NOT NULL,
  kind varchar(8) NOT NULL,
  embedding jsonb NOT NULL,
  dim integer NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mee_claim_idx ON media_evidence_embeddings (claim_id, kind);
CREATE INDEX IF NOT EXISTS mee_created_idx ON media_evidence_embeddings (created_at);
