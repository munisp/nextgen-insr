-- 0127_w34_embedded_delegated_authority.sql — 2026-12-04 (W34, W25 ticket)
-- The embedded bind path carried a FLAT hardcoded ₦50,000,000 delegated-
-- authority cap for every partner product. Under the platform's
-- product-as-data principle the cap is now per-partner-product data:
-- delegated_bind_authority_ngn. Default preserves the historical ₦50M for
-- all existing rows (no behavior change until an operator tunes a row).

ALTER TABLE partner_products
  ADD COLUMN IF NOT EXISTS "delegatedBindAuthorityNgn" numeric(18,2);
UPDATE partner_products
  SET "delegatedBindAuthorityNgn" = 50000000.00
  WHERE "delegatedBindAuthorityNgn" IS NULL;
