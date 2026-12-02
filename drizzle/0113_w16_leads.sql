-- Migration 0113: W16 PUBLIC LLM ADVISOR — leads table (2026-12-02 W16)
-- NDPR-minimal prospect capture. Additive only; no existing tables modified.

CREATE TYPE "lead_source" AS ENUM ('advisor', 'estimate', 'landing');

CREATE TABLE "leads" (
  "id" serial PRIMARY KEY,
  "name" varchar(128) NOT NULL,
  "phone" varchar(20) NOT NULL,
  "product_interest" varchar(64) NOT NULL,
  "source" "lead_source" NOT NULL,
  "locale" varchar(8) NOT NULL DEFAULT 'en',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "consent" boolean NOT NULL
);

CREATE INDEX "leads_phone_idx" ON "leads" ("phone");
CREATE INDEX "leads_source_idx" ON "leads" ("source");
CREATE INDEX "leads_product_idx" ON "leads" ("product_interest");
CREATE INDEX "leads_created_idx" ON "leads" ("created_at");
