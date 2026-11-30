-- 2026-11-30 (W4-A item 2): TB→GL bridge tables.
-- TigerBeetle is the funds ledger of record; gl_entries is the GL journal
-- ledger. This migration creates the CoA mapping (gl_bridge_map — DATA,
-- not inline literals) and the durable posting outbox, and seeds the five
-- launch transfer classes. Unmapped classes fail closed (outbox row goes
-- 'dead' with an error; no fallback literals anywhere).
CREATE TABLE IF NOT EXISTS "gl_bridge_map" (
	"transfer_class" text PRIMARY KEY NOT NULL,
	"debit_account_code" text NOT NULL,
	"debit_account_name" text NOT NULL,
	"credit_account_code" text NOT NULL,
	"credit_account_name" text NOT NULL,
	"description" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gl_posting_outbox" (
	"id" serial PRIMARY KEY NOT NULL,
	"tb_ref" text NOT NULL,
	"transfer_class" text NOT NULL,
	"amount_kobo" bigint NOT NULL,
	"memo" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"journal_ref" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"posted_at" timestamp,
	CONSTRAINT "gl_posting_outbox_tb_ref_unique" UNIQUE("tb_ref")
);
--> statement-breakpoint
-- Seed: the five launch transfer classes (account codes extend the
-- existing GL_ACCOUNTS chart in server/routers/generalLedger.ts).
INSERT INTO "gl_bridge_map" ("transfer_class", "debit_account_code", "debit_account_name", "credit_account_code", "credit_account_name", "description") VALUES
  ('premium_receipt',   '1000', 'Cash & Bank',               '4001', 'Gross Written Premium',     'Policy premium receipt (payPremium / payRenewal)'),
  ('claim_payout',      '5001', 'Claims Incurred',           '1000', 'Cash & Bank',               'Claim settlement payout (settleClaimPayment)'),
  ('recovery_receipt',  '1000', 'Cash & Bank',               '5002', 'Claim Recoveries (contra)', 'Third-party/salvage recovery receipt (W3-B)'),
  ('commission_payout', '5100', 'Agent Commission Expense',  '1000', 'Cash & Bank',               'Agent commission payout approval (W4-A)'),
  ('refund_payout',     '4001', 'Gross Written Premium',     '1000', 'Cash & Bank',               'Premium refund payout — reduces written premium (disputeRefund)')
ON CONFLICT ("transfer_class") DO NOTHING;
