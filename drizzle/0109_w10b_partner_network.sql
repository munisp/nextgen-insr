-- 0109_w10b_partner_network.sql — 2026-12-01 (W10-B)
-- Partner network registry (hospitals, labs, repair shops, towing, surveyors,
-- pharmacies) + medical exam verification + repair estimates.
--
-- Standing rules: no any-literals, exact-kobo money, fail-closed for
-- funds/authz/identity/health-data, PII/health-data minimization (NDPR).

-- ── partner_organizations ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "partner_organizations" (
  "id" serial PRIMARY KEY,
  "tenant_id" integer,
  "type" varchar(32) NOT NULL CHECK ("type" IN ('hospital','laboratory','pharmacy','repair_shop','towing','surveyor')),
  "legal_name" varchar(256) NOT NULL,
  "rc_number" varchar(64),                       -- CAC registration
  "license_number" varchar(128) NOT NULL,
  "license_authority" varchar(64) NOT NULL,      -- MDCN | MLSCN | PCN | FRSC-VIO | state_trade
  "address" text NOT NULL,
  "state" varchar(64) NOT NULL,
  "lga" varchar(128) NOT NULL,
  "contact" jsonb NOT NULL DEFAULT '{}',
  "status" varchar(32) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','vetting','approved','active','suspended','terminated')),
  "vetting_case_id" integer,
  "created_by" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "partner_org_status_idx" ON "partner_organizations" ("status");
CREATE INDEX IF NOT EXISTS "partner_org_type_idx" ON "partner_organizations" ("type");
CREATE INDEX IF NOT EXISTS "partner_org_state_idx" ON "partner_organizations" ("state");
CREATE INDEX IF NOT EXISTS "partner_org_tenant_idx" ON "partner_organizations" ("tenant_id");

-- ── partner_vetting_cases ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "partner_vetting_cases" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "state" varchar(32) NOT NULL DEFAULT 'draft' CHECK ("state" IN ('draft','documents','screening','inspection','approved','rejected')),
  "checklist" jsonb NOT NULL DEFAULT '[]',
  "sanctions_screen_ref" varchar(128),
  "decision_by" integer,
  "decision_at" timestamp,
  "rejection_reason" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "partner_vetting_cases_partner_uniq" UNIQUE ("partner_id")
);

-- ── partner_documents ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "partner_documents" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "doc_type" varchar(32) NOT NULL CHECK ("doc_type" IN ('license','cac','tax','inspection','other')),
  "vault_ref" varchar(256) NOT NULL,
  "verified" boolean NOT NULL DEFAULT false,
  "verified_by" integer,
  "verified_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "partner_doc_partner_idx" ON "partner_documents" ("partner_id");

-- ── partner_service_capabilities ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "partner_service_capabilities" (
  "id" serial PRIMARY KEY,
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "service_code" varchar(128) NOT NULL,
  "service_name" varchar(256) NOT NULL,
  "active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "partner_caps_partner_service_uniq" UNIQUE ("partner_id", "service_code")
);

-- ── medical_exam_requirements ──────────────────────────────────────────────
-- Admin-managed: which test codes are required for a product/coverage+band.
CREATE TABLE IF NOT EXISTS "medical_exam_requirements" (
  "id" serial PRIMARY KEY,
  "product_id" integer REFERENCES "insurance_products"("id"),
  "coverage_type" varchar(64),
  "sum_insured_min" numeric(15,2) NOT NULL DEFAULT 0,
  "sum_insured_max" numeric(15,2) NOT NULL DEFAULT 999999999.99,
  "required_test_codes" jsonb NOT NULL DEFAULT '[]',
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "med_exam_req_product_idx" ON "medical_exam_requirements" ("product_id");
CREATE INDEX IF NOT EXISTS "med_exam_req_cov_idx" ON "medical_exam_requirements" ("coverage_type");

-- ── lab_orders ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "lab_orders" (
  "id" serial PRIMARY KEY,
  "tenant_id" integer,
  "application_id" integer NOT NULL REFERENCES "underwriting_applications"("id"),
  "member_customer_id" integer NOT NULL REFERENCES "customers"("id"),
  "lab_partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "test_codes" jsonb NOT NULL DEFAULT '[]',
  "status" varchar(32) NOT NULL DEFAULT 'issued' CHECK ("status" IN ('issued','scheduled','completed','verified','expired','rejected')),
  "issued_by" integer,
  "expires_at" timestamp NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "lab_orders_app_idx" ON "lab_orders" ("application_id");
CREATE INDEX IF NOT EXISTS "lab_orders_lab_idx" ON "lab_orders" ("lab_partner_id");
CREATE INDEX IF NOT EXISTS "lab_orders_status_idx" ON "lab_orders" ("status");

-- ── lab_results ────────────────────────────────────────────────────────────
-- NDPR minimization: structured flags + vault ref; no free-text diagnosis.
CREATE TABLE IF NOT EXISTS "lab_results" (
  "id" serial PRIMARY KEY,
  "order_id" integer NOT NULL REFERENCES "lab_orders"("id"),
  "received_at" timestamp NOT NULL DEFAULT now(),
  "result_summary" jsonb NOT NULL DEFAULT '[]',  -- [{test_code, flag:"normal"|"abnormal"|"critical", vault_ref}]
  "document_vault_ref" varchar(256),
  "verified" boolean NOT NULL DEFAULT false,
  "verified_by" integer,
  "verified_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "lab_results_order_uniq" UNIQUE ("order_id")
);

-- ── repair_estimates ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "repair_estimates" (
  "id" serial PRIMARY KEY,
  "claim_id" integer NOT NULL REFERENCES "claims"("id"),
  "partner_id" integer NOT NULL REFERENCES "partner_organizations"("id"),
  "items" jsonb NOT NULL DEFAULT '[]',            -- [{part_name, labour_kobo, part_kobo}]
  "total_kobo" integer NOT NULL DEFAULT 0,
  "status" varchar(32) NOT NULL DEFAULT 'submitted' CHECK ("status" IN ('submitted','approved','rejected','supplemented')),
  "decided_by" integer,
  "decided_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "repair_est_claim_idx" ON "repair_estimates" ("claim_id");
CREATE INDEX IF NOT EXISTS "repair_est_partner_idx" ON "repair_estimates" ("partner_id");

-- 2026-12-01: NO production seed data. If integration tests need a
-- deterministic active laboratory, the harness loads
-- tests/integration/fixtures/w10b-seed.sql (test-only, not in migration).
