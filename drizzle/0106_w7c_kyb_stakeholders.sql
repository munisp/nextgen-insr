-- 2026-12-01 (W7-C): KYB stakeholder provisioning + event-based KYC
-- revalidation + expiry-reminder dedup state.
--
--   kyb_stakeholders         — directors/UBOs provisioned from
--                              enhanced-kyc-kyb after KYB approval
--                              (server/lib/stakeholderProvisioning.ts);
--                              idempotent upsert keyed (business_id, id_number).
--   kyc_revalidation_tracker — per-session idempotency watermarks for the
--                              revalidation sweep (server/lib/kycRevalidation.ts).
--   kyc_reminder_log         — T-W7A-2: same-day duplicate suppression for the
--                              30/14/7/1-day expiry reminders (guarded INSERT
--                              ON CONFLICT DO NOTHING is the claim).
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kyb_stakeholders" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" varchar(128) NOT NULL,
	"name" varchar(256) NOT NULL,
	"role" varchar(64) DEFAULT 'director' NOT NULL,
	"id_number" varchar(128) NOT NULL,
	"pep_flag" boolean DEFAULT false NOT NULL,
	"screening_status" varchar(32) DEFAULT 'pending' NOT NULL,
	"screening_ref" varchar(128),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kyb_stakeholders_biz_idnum_uidx" ON "kyb_stakeholders" USING btree ("business_id","id_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kyb_stakeholders_biz_idx" ON "kyb_stakeholders" USING btree ("business_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kyc_revalidation_tracker" (
	"session_id" integer PRIMARY KEY NOT NULL,
	"last_screened_at" timestamp,
	"last_regressed_pii_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kyc_reminder_log" (
	"session_id" integer NOT NULL,
	"threshold_days" integer NOT NULL,
	"sent_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kyc_reminder_log_session_threshold_uidx" ON "kyc_reminder_log" USING btree ("session_id","threshold_days");
