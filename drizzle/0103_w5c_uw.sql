-- 0103_w5c_uw.sql (W5-C, 2026-12-01) — underwriting machinery.
--
-- Closes the referral dead-end and missing operational-UW controls from the
-- engines audit (underwriting-audit.md §3 score 2/10, §4 score 1/10):
--
--   1. uw_authority_matrix   — data-driven per-LoB × amount authority tiers
--      (junior/senior/chief/board) with maker-checker flags, seeded with
--      Nigerian market-sensible NGN thresholds.
--   2. uw_underwriter_tiers  — per-user authority tier grants for underwriter
--      stakeholder holders (admins/supervisors map by role convention).
--   3. uw_guideline_packs    — versioned per-LoB UW guideline packs (required
--      docs, loading boundaries, decline/referral triggers, NAICOM/CBN
--      touchpoints), seeded for motor/health/life/property/agriculture/
--      micro/liability.
--   4. uw_referral_decisions — append-only referral decision audit (actor,
--      reason, tier, pack version, maker/checker stage).
--   5. uw_cession_queue      — durable auto-cession outbox for approvals above
--      treaty retention (queue + fail-loud; never blocks the approval).
--
-- Idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING) — safe to re-apply,
-- matching the 0096/0100/0101 hand-written style. Paired with the drizzle
-- definitions in drizzle/schema.uw.ts (re-exported via drizzle/schema.ts).

-- ── 1. Authority matrix ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "uw_authority_matrix" (
  "id" serial PRIMARY KEY NOT NULL,
  "coverage_type" varchar(32) NOT NULL,            -- coverage_type enum domain + 'ALL' fallback
  "tier" varchar(32) NOT NULL,                     -- junior_underwriter | senior_underwriter | chief_underwriter | board
  "max_sum_insured" numeric(18,2) NOT NULL,
  "requires_maker_checker" boolean DEFAULT false NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "uw_auth_lob_tier_idx" ON "uw_authority_matrix" ("coverage_type", "tier");

-- ── 2. Per-user tier grants ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "uw_underwriter_tiers" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "tier" varchar(32) NOT NULL,
  "granted_by" integer,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "uw_tier_user_idx" ON "uw_underwriter_tiers" ("user_id");

-- ── 3. Guideline packs (versioned) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "uw_guideline_packs" (
  "id" serial PRIMARY KEY NOT NULL,
  "coverage_type" varchar(32) NOT NULL,
  "version" integer NOT NULL,
  "status" varchar(16) DEFAULT 'active' NOT NULL,  -- draft | active | retired
  "rules" jsonb NOT NULL,
  "created_by" integer,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "uw_pack_lob_version_idx" ON "uw_guideline_packs" ("coverage_type", "version");
CREATE INDEX IF NOT EXISTS "uw_pack_lob_status_idx" ON "uw_guideline_packs" ("coverage_type", "status");

-- ── 4. Referral decision audit (append-only) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS "uw_referral_decisions" (
  "id" serial PRIMARY KEY NOT NULL,
  "application_id" integer NOT NULL,
  "application_ref" varchar(128) NOT NULL,
  "decision" varchar(24) NOT NULL,                 -- approved | declined | info_requested
  "stage" varchar(16) DEFAULT 'single' NOT NULL,   -- single | maker | checker
  "checker_of_decision_id" integer,
  "reason" text NOT NULL,
  "decided_by" integer NOT NULL,
  "decided_by_sub" varchar(128) NOT NULL,
  "authority_tier" varchar(32) NOT NULL,
  "guideline_pack_id" integer,
  "final_premium" numeric(15,2),
  "loading_pct" numeric(5,2),
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "uw_dec_app_idx" ON "uw_referral_decisions" ("application_id");
CREATE INDEX IF NOT EXISTS "uw_dec_by_idx" ON "uw_referral_decisions" ("decided_by");
CREATE INDEX IF NOT EXISTS "uw_dec_checker_of_idx" ON "uw_referral_decisions" ("checker_of_decision_id");

-- ── 5. Auto-cession outbox ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "uw_cession_queue" (
  "id" serial PRIMARY KEY NOT NULL,
  "cession_ref" varchar(128) NOT NULL,
  "application_id" integer,
  "policy_id" integer,
  "treaty_id" integer NOT NULL,
  "coverage_type" varchar(32),
  "sum_insured" numeric(18,2) NOT NULL,
  "retention_limit" numeric(18,2) NOT NULL,
  "cession_amount" numeric(18,2) NOT NULL,
  "cession_premium" numeric(18,2) NOT NULL,
  "cession_percentage" numeric(7,2) NOT NULL,
  "status" varchar(16) DEFAULT 'pending' NOT NULL, -- pending | completed | failed
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "tb_transfer_id" varchar(128),
  "created_at" timestamp DEFAULT now() NOT NULL,
  "processed_at" timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "uw_cession_ref_idx" ON "uw_cession_queue" ("cession_ref");
CREATE INDEX IF NOT EXISTS "uw_cession_status_idx" ON "uw_cession_queue" ("status");
CREATE INDEX IF NOT EXISTS "uw_cession_app_idx" ON "uw_cession_queue" ("application_id");

-- ── Seed: authority matrix (NGN thresholds, Nigerian market-sensible) ────────
-- 'ALL' is the fallback band for LoBs without an override. High-hazard
-- classes (aviation/marine/liability/credit) and agriculture carry tighter
-- junior/senior bands; micro is capped at the NAICOM microinsurance ₦2M SI
-- ceiling (board may approve exceptions with maker-checker). Chief-underwriter
-- and board bands always require maker-checker.
INSERT INTO "uw_authority_matrix" ("coverage_type", "tier", "max_sum_insured", "requires_maker_checker") VALUES
  ('ALL',         'junior_underwriter', 5000000,        false),
  ('ALL',         'senior_underwriter', 50000000,       false),
  ('ALL',         'chief_underwriter',  250000000,      true),
  ('ALL',         'board',              999999999999.99, true),
  ('aviation',    'junior_underwriter', 1000000,        false),
  ('aviation',    'senior_underwriter', 25000000,       false),
  ('aviation',    'chief_underwriter',  100000000,      true),
  ('aviation',    'board',              999999999999.99, true),
  ('marine',      'junior_underwriter', 1000000,        false),
  ('marine',      'senior_underwriter', 25000000,       false),
  ('marine',      'chief_underwriter',  100000000,      true),
  ('marine',      'board',              999999999999.99, true),
  ('liability',   'junior_underwriter', 1000000,        false),
  ('liability',   'senior_underwriter', 25000000,       false),
  ('liability',   'chief_underwriter',  100000000,      true),
  ('liability',   'board',              999999999999.99, true),
  ('credit',      'junior_underwriter', 1000000,        false),
  ('credit',      'senior_underwriter', 25000000,       false),
  ('credit',      'chief_underwriter',  100000000,      true),
  ('credit',      'board',              999999999999.99, true),
  ('agriculture', 'junior_underwriter', 2000000,        false),
  ('agriculture', 'senior_underwriter', 20000000,       false),
  ('agriculture', 'chief_underwriter',  100000000,      true),
  ('agriculture', 'board',              999999999999.99, true),
  ('micro',       'junior_underwriter', 2000000,        false),
  ('micro',       'senior_underwriter', 2000000,        false),
  ('micro',       'chief_underwriter',  2000000,        true),
  ('micro',       'board',              10000000,       true)
ON CONFLICT ("coverage_type", "tier") DO NOTHING;

-- ── Seed: per-LoB guideline packs (v1) ───────────────────────────────────────
-- rules JSONB contract (server/lib/uwGuidelines.ts — UwGuidelineRules):
--   requiredDocs: string[]        — documents an approval must evidence
--   loadingPctBounds: {min,max}   — automatable: approval loading outside → refuse
--   maxSumInsured: number|null    — automatable: SI above → decline trigger
--   declineTriggers: string[]     — recorded decline rationales (underwriter-cited)
--   referralTriggers: string[]    — conditions that must route to referral
--   regulatoryNotes: string[]     — NAICOM/CBN/PenCom touchpoints
INSERT INTO "uw_guideline_packs" ("coverage_type", "version", "status", "rules") VALUES
  ('motor', 1, 'active', '{
    "requiredDocs": ["vehicle_registration", "valuation_report_above_10m", "driver_license"],
    "loadingPctBounds": {"min": 0, "max": 75},
    "maxSumInsured": 150000000,
    "declineTriggers": ["vehicle_age_above_15_years_comprehensive", "salvage_title", "si_above_150m"],
    "referralTriggers": ["fleet_above_5_vehicles", "commercial_use_private_policy", "ncd_unverifiable"],
    "regulatoryNotes": ["NAICOM Motor Insurance (Third Party) Act 2023: ₦3M minimum third-party property damage", "NAID vehicle database verification recommended"]
  }'::jsonb),
  ('health', 1, 'active', '{
    "requiredDocs": ["medical_questionnaire", "hmo_accreditation_check"],
    "loadingPctBounds": {"min": 0, "max": 100},
    "maxSumInsured": 100000000,
    "declineTriggers": ["terminal_pre_existing_condition", "si_above_100m"],
    "referralTriggers": ["pre_existing_condition_declared", "chronic_condition_loading_review", "age_above_65_new_entry"],
    "regulatoryNotes": ["NHIA Act 2022 mandatory basic minimum package", "NAICOM health insurance operational guidelines: waiting periods per benefit"]
  }'::jsonb),
  ('life', 1, 'active', '{
    "requiredDocs": ["medical_exam_above_5m_si", "financial_underwriting_above_50m_si", "identity_verification"],
    "loadingPctBounds": {"min": 0, "max": 150},
    "maxSumInsured": 500000000,
    "declineTriggers": ["si_above_500m", "hazardous_occupation_uninsurable", "si_exceeds_20x_annual_income"],
    "referralTriggers": ["si_above_5m_without_medical", "bmi_outside_band", "hazardous_pastime_declared"],
    "regulatoryNotes": ["NAICOM life business classification rules", "contestability and suicide clause wording per NAICOM policyholder protection guidelines"]
  }'::jsonb),
  ('property', 1, 'active', '{
    "requiredDocs": ["survey_report_above_50m", "title_document", "construction_class_declaration"],
    "loadingPctBounds": {"min": 0, "max": 100},
    "maxSumInsured": 1000000000,
    "declineTriggers": ["si_above_1bn", "unoccupied_above_180_days", "si_above_rebuilding_cost_150pct"],
    "referralTriggers": ["flood_plain_location", "riot_prone_zone", "thatched_construction"],
    "regulatoryNotes": ["NAICOM market conduct: average clause disclosure required", "Lagos State building control regulations for high-value risks"]
  }'::jsonb),
  ('agriculture', 1, 'active', '{
    "requiredDocs": ["farm_inspection_report", "crop_calendar", "livestock_identification"],
    "loadingPctBounds": {"min": 0, "max": 50},
    "maxSumInsured": 100000000,
    "declineTriggers": ["si_above_100m", "outside_planting_window", "moral_hazard_history"],
    "referralTriggers": ["area_yield_index_unavailable", "livestock_mortality_waiting_period_waiver", "hectarage_above_50"],
    "regulatoryNotes": ["NAICOM agricultural insurance guidelines", "CBN Anchor Borrowers Programme insurance requirements"]
  }'::jsonb),
  ('micro', 1, 'active', '{
    "requiredDocs": ["simplified_proposal_form"],
    "loadingPctBounds": {"min": 0, "max": 25},
    "maxSumInsured": 2000000,
    "declineTriggers": ["si_above_2m_naicom_cap", "more_than_3_knockout_answers"],
    "referralTriggers": ["borderline_knockout_answer"],
    "regulatoryNotes": ["NAICOM microinsurance guidelines: SI capped at ₦2M", "NAICOM microinsurance: simplified UW with at most 3 knock-out questions", "weekly/monthly premium collection support required"]
  }'::jsonb),
  ('liability', 1, 'active', '{
    "requiredDocs": ["sector_declaration", "claims_made_retroactive_date_evidence", "contract_review_above_25m"],
    "loadingPctBounds": {"min": 0, "max": 100},
    "maxSumInsured": 250000000,
    "declineTriggers": ["si_above_250m", "known_circumstance_at_inception", "excluded_sector"],
    "referralTriggers": ["retroactive_date_gap", "us_canada_jurisdiction_exposure", "professional_indemnity_new_profession"],
    "regulatoryNotes": ["NAICOM liability class approval requirements", "claims-made wording must disclose retroactive date per NAICOM policyholder protection rules"]
  }'::jsonb)
ON CONFLICT ("coverage_type", "version") DO NOTHING;
