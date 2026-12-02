-- Migration 0115_w15_claims_ai.sql — 2026-12-02 W15
-- CLAIMS-AI WIRING wave schema additions.
-- All additive; no existing column/table altered.

-- 1. claim_documents: add perceptual hash column for duplicate-image detection.
ALTER TABLE claim_documents
  ADD COLUMN IF NOT EXISTS phash varchar(16);

CREATE INDEX IF NOT EXISTS cd_phash_idx ON claim_documents(phash)
  WHERE phash IS NOT NULL;

-- 2. claims: intake_scores JSONB column (stores fraud/damage/duplicate/ocr metadata).
-- Using JSONB on claims.metadata is the existing pattern; we keep it there.
-- No new column needed — metadata is already json (schema.ts:4980).

-- 3. wa_claims migration marker: track which wa_claims rows have been backfilled.
ALTER TABLE wa_claims
  ADD COLUMN IF NOT EXISTS migrated_to_claim_id varchar(64);

CREATE INDEX IF NOT EXISTS idx_wa_claims_migrated ON wa_claims(migrated_to_claim_id)
  WHERE migrated_to_claim_id IS NOT NULL;

-- 4. claims: dedupKey for idempotent WhatsApp FNOL (2026-12-02 W15 fix cycle R2).
-- sha256(phone + policyId + incidentDate + claimType + descriptionHash + optionalClientKey)
ALTER TABLE claims
  ADD COLUMN IF NOT EXISTS dedupKey varchar(64);

-- Partial unique index: NULL dedupKey is allowed (web claims may not set it),
-- but any non-NULL value must be unique.
CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_dedupKey ON claims(dedupKey)
  WHERE dedupKey IS NOT NULL;

-- 5. Ensure claim_documents has the right indexes for the new photo-attach flow.
-- claimIdx already exists (schema.ts:5021).

-- 6. cv_damage_assessments already has claimId, imageUrl, damageType, etc.
-- No schema change needed.
