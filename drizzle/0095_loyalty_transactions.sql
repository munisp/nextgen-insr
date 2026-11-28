-- 0095 (2026-11-28, T-C3-4 / C4a): loyalty_transactions — the loyalty points
-- ledger written by server/routers/promotions.ts earnPoints (:422),
-- redeemPoints (:511) and applyReferral (:628/:634).
--
-- ROOT CAUSE: the pgTable definition lived ONLY in the
-- insurance-extended-schema.ts sidecar (drizzle/insurance-extended-schema.ts:75)
-- which the canonical schema chain (drizzle/schema.ts — the path
-- drizzle.config.ts reads, consumed by drizzle-kit push) never exported, and
-- NO migration created the table. Every ledger insert therefore failed in
-- production with 42P01 (relation "loyalty_transactions" does not exist),
-- taking down the earn / redeem / referral mutations on the loyalty funds
-- path. drizzle/schema.ts now re-exports loyaltyTransactions (same sidecar
-- re-export pattern as schema.additions / schema.innovations); this
-- migration creates the table for migration-driven databases.
--
-- Columns transcribed EXACTLY from the sidecar definition — the same columns
-- the three writers insert (accountId, points, type, description, orderId);
-- no invented columns. The sidecar definition declares NO foreign keys and
-- NO secondary indexes (all three writers are INSERT-only; no reader queries
-- this table yet), so none are fabricated here — this is a hand-authored
-- transcription in the same convention as 0093_savings_pension_domain.sql.
-- Idempotent: safe to re-apply (IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS "loyalty_transactions" (
  "id" serial PRIMARY KEY,
  "accountId" integer NOT NULL,
  "points" integer NOT NULL,
  "type" varchar(32) NOT NULL,
  "description" text,
  "orderId" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
