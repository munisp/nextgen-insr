-- 0118_w19_partners.sql — 2026-12-02 (W19)
-- Partner-networks expansion: 9 new tables + partner type CHECK widening.
--
-- STANDING RULES: additive-only; no DROP of existing constraints unless
-- guarded by pg_constraint definition match; exact-kobo; NDPR PII
-- minimization; fail-closed for identity/funds.

-- 2026-12-02 W19: widens type CHECK 6→33 (additive enum widening, no data
-- rewrite; old constraint def guard).
-- The base migration 0109_w10b created partner_organizations with an inline
-- CHECK on the "type" column restricting it to 6 types.  PostgreSQL auto-names
-- inline CHECKs (typically "partner_organizations_type_check") and stores the
-- definition as CHECK (((type)::text = ANY (ARRAY[...]))), not the literal IN
-- syntax.  We iterate over every CHECK constraint on the "type" column, test
-- whether its definition contains the old 6-type set, and drop it by its real
-- name before adding the widened 33-type constraint.
DO $$
DECLARE
  con_rec RECORD;
  type_col_num smallint;
BEGIN
  SELECT attnum INTO type_col_num
  FROM pg_attribute
  WHERE attrelid = 'partner_organizations'::regclass
    AND attname = 'type';

  FOR con_rec IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'partner_organizations'::regclass
      AND contype = 'c'
      AND conkey @> ARRAY[type_col_num]
  LOOP
    IF con_rec.def LIKE '%hospital%'
       AND con_rec.def LIKE '%laboratory%'
       AND con_rec.def LIKE '%pharmacy%'
       AND con_rec.def LIKE '%repair_shop%'
       AND con_rec.def LIKE '%towing%'
       AND con_rec.def LIKE '%surveyor%'
       AND con_rec.def NOT LIKE '%bank%'
    THEN
      EXECUTE format('ALTER TABLE "partner_organizations" DROP CONSTRAINT %I', con_rec.conname);
    END IF;
  END LOOP;
END $$;

ALTER TABLE "partner_organizations"
  ADD CONSTRAINT "partner_organizations_type_check"
  CHECK ("type" IN ('hospital','laboratory','pharmacy','repair_shop','towing','surveyor','agent_aggregator','bank','fintech_wallet','telco','device_retailer','ecommerce','hmo','agric_supplier','fleet_operator','logistics','nin_verification','bvn_verification','frsc_verification','vio_verification','credit_bureau','reinsurer','reinsurance_broker','employer','cooperative','religious_body','school','ride_hailing','paystack','flutterwave','remita','embedded_partner','white_label_tenant'));

-- ── partner_type_packs ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "partner_type_packs" (
  "id" serial PRIMARY KEY,
  "partner_type" varchar(32) NOT NULL UNIQUE,
  "category" varchar(32) NOT NULL,
  "display_name" varchar(128) NOT NULL,
  "required_docs" jsonb NOT NULL DEFAULT '[]',
  "capture_fields" jsonb NOT NULL DEFAULT '[]',
  "default_commission_bps" integer NOT NULL DEFAULT 500,
  "license_authorities" jsonb NOT NULL DEFAULT '[]',
  "service_capabilities" jsonb NOT NULL DEFAULT '[]',
  "onboarding_notes" text,
  "active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "partner_type_pack_type_idx" ON "partner_type_packs" ("partner_type");
CREATE INDEX IF NOT EXISTS "partner_type_pack_cat_idx" ON "partner_type_packs" ("category");

-- ── bank_mandates ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "bank_mandates" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "customer_id" integer NOT NULL REFERENCES "customers"("id"),
  "policy_id" integer REFERENCES "policies"("id"),
  "bvn_token_ref" varchar(128) NOT NULL,
  "account_number_tail" varchar(4),
  "bank_code" varchar(8) NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','registered','confirmed','revoked','failed')),
  "idempotency_key" varchar(64) NOT NULL UNIQUE,
  "provider_ref" varchar(128),
  "confirmed_at" timestamp,
  "revoked_at" timestamp,
  "revoke_reason" text,
  "metadata" jsonb NOT NULL DEFAULT '{}',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "bank_mandate_partner_idx" ON "bank_mandates" ("partner_id");
CREATE INDEX IF NOT EXISTS "bank_mandate_customer_idx" ON "bank_mandates" ("customer_id");
CREATE INDEX IF NOT EXISTS "bank_mandate_status_idx" ON "bank_mandates" ("status");

-- ── bordereaux_runs ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "bordereaux_runs" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "period_start" timestamp NOT NULL,
  "period_end" timestamp NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'generating' CHECK ("status" IN ('generating','completed','failed')),
  "policy_count" integer NOT NULL DEFAULT 0,
  "claim_count" integer NOT NULL DEFAULT 0,
  "total_premium_kobo" integer NOT NULL DEFAULT 0,
  "total_claim_kobo" integer NOT NULL DEFAULT 0,
  "csv_vault_ref" varchar(256),
  "generated_by" integer,
  "generated_at" timestamp,
  "error_message" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "bordereaux_partner_period_uniq" UNIQUE ("partner_id", "period_start")
);
CREATE INDEX IF NOT EXISTS "bordereaux_partner_idx" ON "bordereaux_runs" ("partner_id");

-- ── wallet_mandates ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "wallet_mandates" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "customer_id" integer NOT NULL REFERENCES "customers"("id"),
  "policy_id" integer REFERENCES "policies"("id"),
  "wallet_provider" varchar(32) NOT NULL CHECK ("wallet_provider" IN ('opay','palmpay','kuda','moniepoint')),
  "wallet_id_hash" varchar(64) NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','active','paused','revoked','failed')),
  "idempotency_key" varchar(64) NOT NULL UNIQUE,
  "provider_ref" varchar(128),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "wallet_mandate_partner_idx" ON "wallet_mandates" ("partner_id");
CREATE INDEX IF NOT EXISTS "wallet_mandate_customer_idx" ON "wallet_mandates" ("customer_id");

-- ── wallet_transactions ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "wallet_transactions" (
  "id" serial PRIMARY KEY,
  "mandate_id" integer NOT NULL REFERENCES "wallet_mandates"("id"),
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "provider_tx_id" varchar(128) NOT NULL UNIQUE,
  "amount_kobo" integer NOT NULL,
  "revenue_share_kobo" integer NOT NULL DEFAULT 0,
  "platform_fee_kobo" integer NOT NULL DEFAULT 0,
  "net_premium_kobo" integer NOT NULL DEFAULT 0,
  "status" varchar(32) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','success','failed','reversed')),
  "webhook_received_at" timestamp,
  "settled_at" timestamp,
  "metadata" jsonb NOT NULL DEFAULT '{}',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "wallet_tx_mandate_idx" ON "wallet_transactions" ("mandate_id");
CREATE INDEX IF NOT EXISTS "wallet_tx_partner_idx" ON "wallet_transactions" ("partner_id");

-- ── verification_results ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "verification_results" (
  "id" serial PRIMARY KEY,
  "verification_type" varchar(32) NOT NULL CHECK ("verification_type" IN ('nin','bvn','vehicle')),
  "subject_ref_hash" varchar(64) NOT NULL,
  "status" varchar(32) NOT NULL CHECK ("status" IN ('verified','failed','post_issue_review','rate_limited','unavailable')),
  "provider" varchar(32) NOT NULL CHECK ("provider" IN ('nimc','nibss','frsc')),
  "provider_ref" varchar(128),
  "name_match_score" integer,
  "verified_at" timestamp,
  "review_reason" text,
  "metadata" jsonb NOT NULL DEFAULT '{}',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "verification_type_hash_uniq" UNIQUE ("verification_type", "subject_ref_hash")
);
CREATE INDEX IF NOT EXISTS "verification_type_idx" ON "verification_results" ("verification_type");
CREATE INDEX IF NOT EXISTS "verification_status_idx" ON "verification_results" ("status");

-- ── telco_mandates ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "telco_mandates" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "customer_id" integer NOT NULL REFERENCES "customers"("id"),
  "policy_id" integer REFERENCES "policies"("id"),
  "msisdn_hash" varchar(64) NOT NULL,
  "carrier" varchar(16) NOT NULL CHECK ("carrier" IN ('mtn','airtel','glo','9mobile')),
  "status" varchar(32) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','active','paused','revoked','failed')),
  "idempotency_key" varchar(64) NOT NULL UNIQUE,
  "provider_ref" varchar(128),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "telco_mandate_partner_idx" ON "telco_mandates" ("partner_id");
CREATE INDEX IF NOT EXISTS "telco_mandate_customer_idx" ON "telco_mandates" ("customer_id");

-- ── group_schemes ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "group_schemes" (
  "id" serial PRIMARY KEY,
  "tenant_id" integer,
  "scheme_name" varchar(256) NOT NULL,
  "scheme_type" varchar(32) NOT NULL CHECK ("scheme_type" IN ('employer','cooperative','religious_body','school')),
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "product_id" integer NOT NULL REFERENCES "insurance_products"("id"),
  "master_policy_number" varchar(32) UNIQUE,
  "premium_per_member_kobo" integer NOT NULL,
  "total_members" integer NOT NULL DEFAULT 0,
  "total_premium_kobo" integer NOT NULL DEFAULT 0,
  "debit_mandate_active" boolean NOT NULL DEFAULT false,
  "status" varchar(32) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft','active','suspended','closed')),
  "created_by" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "group_scheme_partner_idx" ON "group_schemes" ("partner_id");
CREATE INDEX IF NOT EXISTS "group_scheme_type_idx" ON "group_schemes" ("scheme_type");
CREATE INDEX IF NOT EXISTS "group_scheme_status_idx" ON "group_schemes" ("status");

-- ── group_scheme_members ───────────────────────────────────────────────────
-- 2026-12-02 W19: NDPR PII minimization — NEVER store raw MSISDN.
-- msisdnHash = SHA-256(raw), msisdnLast4 = last-4 for admin display,
-- msisdnEncrypted = AES-GCM encrypted via encryptPii for telco billing CSV generation.
CREATE TABLE IF NOT EXISTS "group_scheme_members" (
  "id" serial PRIMARY KEY,
  "scheme_id" integer NOT NULL REFERENCES "group_schemes"("id"),
  "full_name" varchar(256) NOT NULL,
  "msisdn_hash" varchar(64) NOT NULL,
  "msisdn_last4" varchar(4),
  "msisdn_encrypted" varchar(512),
  "email" varchar(128),
  "employee_id" varchar(32),
  "nin_hash" varchar(64),
  "bvn_hash" varchar(64),
  "verification_status" varchar(32) NOT NULL DEFAULT 'pending' CHECK ("verification_status" IN ('pending','verified','failed','post_issue_review')),
  "policy_id" integer REFERENCES "policies"("id"),
  "premium_kobo" integer NOT NULL DEFAULT 0,
  "row_hash" varchar(64) NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "group_member_row_hash_uniq" UNIQUE ("scheme_id", "row_hash")
);
CREATE INDEX IF NOT EXISTS "group_member_scheme_idx" ON "group_scheme_members" ("scheme_id");
CREATE INDEX IF NOT EXISTS "group_member_phone_idx" ON "group_scheme_members" ("scheme_id", "msisdn_last4");

-- ── seed partner_type_packs (27 types; base W10-B supplies 6) ──────────────
INSERT INTO "partner_type_packs"
  ("partner_type","category","display_name","required_docs","capture_fields","default_commission_bps","license_authorities","service_capabilities","onboarding_notes","active")
VALUES
  ('agent_aggregator','distribution','Agent Aggregator','[{"docType":"license","description":"NAICOM registration","mandatory":true}]','[{"field":"aggregator_code","type":"string","mandatory":true}]',700,'["NAICOM"]','["agent_onboarding"]','Requires NAICOM license.',true),
  ('bank','distribution','Bank / Bancassurance','[{"docType":"license","description":"CBN banking license","mandatory":true}]','[{"field":"branch_code","type":"string","mandatory":true}]',500,'["CBN"]','["bancassurance"]','BVN consent + NIBSS mandate.',true),
  ('fintech_wallet','distribution','Fintech / Wallet','[{"docType":"license","description":"CBN MMO license","mandatory":true}]','[{"field":"wallet_provider","type":"enum","mandatory":true}]',600,'["CBN"]','["wallet_debit"]','Webhook sig verification.',true),
  ('telco','distribution','Telco','[{"docType":"license","description":"NCC license","mandatory":true}]','[{"field":"carrier","type":"enum","mandatory":true}]',800,'["NCC"]','["airtime_deduction"]','MO API billing.',true),
  ('device_retailer','distribution','Device Retailer','[{"docType":"license","description":"State trade license","mandatory":true}]','[{"field":"imei","type":"string","mandatory":true}]',500,'["state_trade"]','["pos_sale"]','IMEI + geo-tag.',true),
  ('ecommerce','distribution','E-commerce','[{"docType":"license","description":"CAC certificate","mandatory":true}]','[{"field":"checkout_embed_id","type":"string","mandatory":true}]',400,'["CAC"]','["checkout_embed"]','Cart upsell.',true),
  ('hmo','service','HMO Partner','[{"docType":"license","description":"NHIA license","mandatory":true}]','[{"field":"hmo_code","type":"string","mandatory":true}]',300,'["NHIA"]','["eligibility_check"]','Pre-auth workflow.',true),
  ('agric_supplier','service','Agric Supplier','[{"docType":"license","description":"State agric board license","mandatory":true}]','[{"field":"commodity","type":"string","mandatory":true}]',350,'["state_agric"]','["crop_insurance"]','Seasonal cover.',true),
  ('fleet_operator','service','Fleet Operator','[{"docType":"license","description":"FMIS fleet license","mandatory":true}]','[{"field":"fleet_size","type":"integer","mandatory":true}]',400,'["FMIS"]','["fleet_cover"]','GPS tracking required.',true),
  ('logistics','service','Logistics Partner','[{"docType":"license","description":"FMIS logistics license","mandatory":true}]','[{"field":"vehicle_count","type":"integer","mandatory":true}]',450,'["FMIS"]','["cargo_cover"]','Route risk assessment.',true),
  ('nin_verification','data_verification','NIN Verification','[{"docType":"license","description":"NIMC license","mandatory":true}]','[{"field":"nin_api_key","type":"string","mandatory":true}]',200,'["NIMC"]','["nin_lookup"]','NIMC API integration.',true),
  ('bvn_verification','data_verification','BVN Verification','[{"docType":"license","description":"NIBSS license","mandatory":true}]','[{"field":"bvn_api_key","type":"string","mandatory":true}]',200,'["NIBSS"]','["bvn_lookup"]','NIBSS API integration.',true),
  ('frsc_verification','data_verification','FRSC Verification','[{"docType":"license","description":"FRSC license","mandatory":true}]','[{"field":"frsc_api_key","type":"string","mandatory":true}]',200,'["FRSC"]','["vehicle_lookup"]','FRSC API integration.',true),
  ('vio_verification','data_verification','VIO Verification','[{"docType":"license","description":"VIO license","mandatory":true}]','[{"field":"vio_api_key","type":"string","mandatory":true}]',200,'["VIO"]','["vehicle_lookup"]','VIO API integration.',true),
  ('credit_bureau','data_verification','Credit Bureau','[{"docType":"license","description":"CBN credit bureau license","mandatory":true}]','[{"field":"bureau_api_key","type":"string","mandatory":true}]',250,'["CBN"]','["credit_check"]','CRC / CreditRegistry.',true),
  ('reinsurer','reinsurance','Reinsurer','[{"docType":"license","description":"NAICOM reinsurer license","mandatory":true}]','[{"field":"naicom_ref","type":"string","mandatory":true}]',150,'["NAICOM"]','["reinsurance_treaty"]','Treaty placement.',true),
  ('reinsurance_broker','reinsurance','Reinsurance Broker','[{"docType":"license","description":"NAICOM reinsurance broker license","mandatory":true}]','[{"field":"naicom_ref","type":"string","mandatory":true}]',200,'["NAICOM"]','["reinsurance_placement"]','Brokerage arrangement.',true),
  ('employer','institutional','Employer','[{"docType":"license","description":"CAC certificate","mandatory":true}]','[{"field":"employee_count","type":"integer","mandatory":true}]',300,'["CAC"]','["group_scheme"]','HR-API or CSV roster.',true),
  ('cooperative','institutional','Cooperative','[{"docType":"license","description":"CAC certificate","mandatory":true}]','[{"field":"member_count","type":"integer","mandatory":true}]',300,'["CAC"]','["group_scheme"]','Member consent workflow.',true),
  ('religious_body','institutional','Religious Body','[{"docType":"license","description":"CAC certificate","mandatory":true}]','[{"field":"congregation_size","type":"integer","mandatory":true}]',300,'["CAC"]','["group_scheme"]','Congregation roster.',true),
  ('school','institutional','School','[{"docType":"license","description":"Ministry of Education license","mandatory":true}]','[{"field":"student_count","type":"integer","mandatory":true}]',300,'["min_education"]','["group_scheme"]','Parental consent.',true),
  ('ride_hailing','white_label','Ride-Hailing Platform','[{"docType":"license","description":"State transport license","mandatory":true}]','[{"field":"driver_count","type":"integer","mandatory":true}]',500,'["state_transport"]','["embedded_cover"]','Per-trip micro-cover.',true),
  ('paystack','payment','Paystack','[{"docType":"license","description":"PCI-DSS cert","mandatory":true}]','[{"field":"secret_key","type":"string","mandatory":true}]',400,'["PCI-DSS"]','["payment_gateway"]','Webhook integration.',true),
  ('flutterwave','payment','Flutterwave','[{"docType":"license","description":"PCI-DSS cert","mandatory":true}]','[{"field":"secret_key","type":"string","mandatory":true}]',400,'["PCI-DSS"]','["payment_gateway"]','Webhook integration.',true),
  ('remita','payment','Remita','[{"docType":"license","description":"CBN PSSP license","mandatory":true}]','[{"field":"merchant_id","type":"string","mandatory":true}]',350,'["CBN"]','["payment_gateway"]','Mandate API.',true),
  ('embedded_partner','white_label','Embedded Partner','[{"docType":"license","description":"NAICOM registration","mandatory":true}]','[{"field":"embed_domain","type":"string","mandatory":true}]',600,'["NAICOM"]','["embedded_ui"]','White-label iframe.',true),
  ('white_label_tenant','white_label','White-Label Tenant','[{"docType":"license","description":"NAICOM registration","mandatory":true}]','[{"field":"tenant_id","type":"string","mandatory":true}]',700,'["NAICOM"]','["white_label_portal"]','Full tenant isolation.',true)
ON CONFLICT ("partner_type") DO NOTHING;
