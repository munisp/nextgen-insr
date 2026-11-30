-- 0102_w5b_claims.sql — 2026-12-01 (W5-B claims integrity wave)
--
-- (A) Pre-settlement fraud gate config (server/lib/claimFraudGate.ts).
-- (B) claim_stp_tiers SEED (migration 0087 created the table but no rows —
--     the parametric fraud gate was inert: fraudGateRequired() always false).
-- (C) Claims SLA engine tables (server/lib/claimSla.ts): per-LoB targets,
--     NAICOM-aligned (ack ≤24h; settlement ≤30d life / ≤90d non-life, same
--     windows as the read-only report in server/routers/naicomCompliance.ts),
--     plus an append-style breach ledger consumed by the sweep + dashboard.
-- (D) Per-product claim exclusions (server/lib/claimExclusions.ts) enforced
--     at adjudication — data-driven, admin-managed, fail-closed unknown.

-- ── (A) fraud gate threshold ────────────────────────────────────────────────
-- heuristic-v1 scores are clamped to [0,1]; 0.66 is the scorer's documented
-- 'high' band boundary (server/lib/claimRiskScorer.ts).
INSERT INTO system_config (key, value, description, "updatedBy")
VALUES (
  'claims.fraud.settleBlockThreshold',
  '0.66',
  'Pre-settlement fraud gate: heuristic-v1 claim-risk scores >= this threshold block settlement and hold the claim to investigation (W5-B). Scores are [0,1]; 0.66 = high-band boundary.',
  'migration-0102'
)
ON CONFLICT (key) DO NOTHING;

-- ── (B) claim_stp_tiers seed ────────────────────────────────────────────────
-- Platform default row (product_id NULL): documents the preserved ₦200,000
-- default cap (claimsJourneyPolicy.J03_AUTO_ADJUDICATION_CAP_NGN). NULLs are
-- distinct under the (product_id, tier_name) UNIQUE, hence the NOT EXISTS guard.
INSERT INTO claim_stp_tiers (product_id, tier_name, auto_approve_cap, max_fraud_score, is_active)
SELECT NULL, 'platform_default', 200000.00, NULL, true
WHERE NOT EXISTS (
  SELECT 1 FROM claim_stp_tiers WHERE product_id IS NULL AND tier_name = 'platform_default'
);

-- Per-parametric-product tiers with a REAL fraud bound, so
-- fraudGateRequired(productId) is true and auto-payout requires a live fraud
-- score ≤ bound (fraud-detection-go scale 0–100; 60 = the service's own
-- review threshold, config FRAUD_REVIEW_SCORE). Cap = the product's maximum
-- configured parametric payout (auto-adjudication can never exceed the
-- product's own fixed payout).
INSERT INTO claim_stp_tiers (product_id, tier_name, auto_approve_cap, max_fraud_score, is_active)
SELECT pp.product_id, 'parametric_auto', MAX(pp.payout_amount), 60.00, true
FROM parametric_products pp
WHERE pp.status = 'active'
GROUP BY pp.product_id
ON CONFLICT (product_id, tier_name) DO NOTHING;

-- ── (C) claims SLA engine ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "claim_sla_targets" (
  "id" serial PRIMARY KEY,
  "lob" varchar(32) NOT NULL,                    -- 'life' | 'non_life' | '*' (fallback)
  "ack_sla_hours" integer NOT NULL,              -- acknowledgment window (NAICOM 24h)
  "first_response_sla_hours" integer NOT NULL,   -- first substantive response window
  "settlement_sla_days" integer NOT NULL,        -- settlement window (NAICOM 30d life / 90d non-life)
  "escalate_to_role" varchar(64) NOT NULL DEFAULT 'supervisor',
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "claim_sla_targets_lob_uniq" UNIQUE ("lob")
);

INSERT INTO "claim_sla_targets" ("lob", "ack_sla_hours", "first_response_sla_hours", "settlement_sla_days")
VALUES
  ('life',     24, 72, 30),
  ('non_life', 24, 72, 90),
  ('*',        24, 72, 90)
ON CONFLICT ("lob") DO NOTHING;

-- Breach ledger: one row per (claim, sla_type) — the UNIQUE makes sweep
-- replays idempotent; escalated/resolved track the lifecycle.
CREATE TABLE IF NOT EXISTS "claim_sla_breaches" (
  "id" serial PRIMARY KEY,
  "claim_id" integer NOT NULL REFERENCES "claims"("id"),
  "sla_type" varchar(32) NOT NULL,               -- 'ack' | 'first_response' | 'settlement'
  "deadline_at" timestamp NOT NULL,
  "breached_at" timestamp NOT NULL DEFAULT now(),
  "escalated" boolean NOT NULL DEFAULT false,
  "resolved_at" timestamp,
  "metadata" json,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "claim_sla_breaches_claim_type_uniq" UNIQUE ("claim_id", "sla_type")
);
CREATE INDEX IF NOT EXISTS "csb_claim_idx" ON "claim_sla_breaches" ("claim_id");
CREATE INDEX IF NOT EXISTS "csb_breached_at_idx" ON "claim_sla_breaches" ("breached_at");

-- ── (D) per-product claim exclusions ────────────────────────────────────────
-- exclusion_code matches claims."claimType" after normalization (lowercase,
-- trim, whitespace→underscore); a trailing '*' makes it a prefix rule.
-- product_id NULL = platform-wide rule. Enforced at adjudication
-- (approve / partially_approve) — a matching exclusion BLOCKS the approval
-- (fail-closed); rejections are always allowed.
CREATE TABLE IF NOT EXISTS "claim_exclusions" (
  "id" serial PRIMARY KEY,
  "product_id" integer REFERENCES "insurance_products"("id"),
  "exclusion_code" varchar(128) NOT NULL,
  "description" text NOT NULL,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
-- NULL product_id must not duplicate platform-wide rules:
CREATE UNIQUE INDEX IF NOT EXISTS "claim_exclusions_product_code_uniq"
  ON "claim_exclusions" (COALESCE("product_id", 0), "exclusion_code");
CREATE INDEX IF NOT EXISTS "claim_exclusions_product_idx" ON "claim_exclusions" ("product_id");
