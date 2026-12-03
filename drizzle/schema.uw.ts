/**
 * schema.uw.ts — W5-C (2026-12-01) underwriting machinery tables.
 *
 * Sidecar schema (same pattern as insurance-extended-schema.ts): table
 * definitions for the referral queue / authority matrix / guideline packs /
 * auto-cession queue built in W5-C. Paired with hand-written migration
 * drizzle/0103_w5c_uw.sql (hand-authored transcription, as with 0093/0095).
 * Re-exported from drizzle/schema.ts so drizzle-kit push targets create them.
 *
 * No name collisions with schema.ts / schema.additions.ts /
 * schema.innovations.ts (verified 2026-12-01: the `uw_` prefix is unused
 * anywhere else in the schema chain).
 */
import {
  pgTable,
  serial,
  integer,
  varchar,
  text,
  boolean,
  timestamp,
  numeric,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// ─── UW Authority Matrix (per-LoB × amount tiers) ────────────────────────────
/**
 * Data-driven underwriting authority matrix. One row per
 * (coverage_type, tier): the maximum sum insured (NGN) a holder of that tier
 * may decide for that line of business, and whether decisions in the band
 * require maker-checker (a second, distinct underwriter countersigning).
 *
 * coverage_type uses the coverage_type enum domain plus the literal 'ALL'
 * as the fallback row set when no LoB-specific row exists. Resolution picks
 * the exact-LoB row first, then 'ALL'; the smallest max_sum_insured that
 * covers the amount wins; nothing covering the amount = over all authority
 * (escalate). Seeded with Nigerian market-sensible thresholds in
 * 0103_w5c_uw.sql.
 */
export const uwAuthorityMatrix = pgTable(
  "uw_authority_matrix",
  {
    id: serial("id").primaryKey(),
    coverageType: varchar("coverage_type", { length: 32 }).notNull(),
    tier: varchar("tier", { length: 32 }).notNull(),
    maxSumInsured: numeric("max_sum_insured", { precision: 18, scale: 2 }).notNull(),
    requiresMakerChecker: boolean("requires_maker_checker").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    lobTierIdx: uniqueIndex("uw_auth_lob_tier_idx").on(t.coverageType, t.tier),
  })
);
export type UwAuthorityMatrixRow = typeof uwAuthorityMatrix.$inferSelect;
export type InsertUwAuthorityMatrixRow = typeof uwAuthorityMatrix.$inferInsert;

// ─── UW Underwriter Tier Grants ───────────────────────────────────────────────
/**
 * Per-user authority tier grants for holders of an active
 * stakeholder_profiles underwriter record. Platform admins/supervisors map
 * to chief/senior by role convention (see server/lib/underwritingAuthority.ts);
 * everyone else's tier comes from THIS table (default junior when granted an
 * underwriter profile but no explicit row — least privilege, fail-closed).
 */
export const uwUnderwriterTiers = pgTable(
  "uw_underwriter_tiers",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull(),
    tier: varchar("tier", { length: 32 }).notNull(),
    grantedBy: integer("granted_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    userIdx: uniqueIndex("uw_tier_user_idx").on(t.userId),
  })
);
export type UwUnderwriterTierRow = typeof uwUnderwriterTiers.$inferSelect;
export type InsertUwUnderwriterTierRow = typeof uwUnderwriterTiers.$inferInsert;

// ─── UW Guideline Packs (per-LoB, versioned) ─────────────────────────────────
/**
 * Versioned per-LoB underwriting guideline packs. `rules` is a structured
 * JSONB document (see UwGuidelineRules in server/lib/uwGuidelines.ts):
 * required documents, loading-factor boundaries, automatable decline/referral
 * thresholds and NAICOM/CBN touchpoints. A new version INSERTS a row and
 * retires the previous active one — packs are never mutated in place, so a
 * decision can always be traced to the pack version enforced at the time
 * (uw_referral_decisions.guideline_pack_id).
 */
export const uwGuidelinePacks = pgTable(
  "uw_guideline_packs",
  {
    id: serial("id").primaryKey(),
    coverageType: varchar("coverage_type", { length: 32 }).notNull(),
    version: integer("version").notNull(),
    status: varchar("status", { length: 16 }).default("active").notNull(), // draft | active | retired
    rules: jsonb("rules").notNull(),
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    lobVersionIdx: uniqueIndex("uw_pack_lob_version_idx").on(t.coverageType, t.version),
    lobStatusIdx: index("uw_pack_lob_status_idx").on(t.coverageType, t.status),
  })
);
export type UwGuidelinePackRow = typeof uwGuidelinePacks.$inferSelect;
export type InsertUwGuidelinePackRow = typeof uwGuidelinePacks.$inferInsert;

// ─── UW Referral Decisions (append-only decision audit) ──────────────────────
/**
 * Append-only audit of every underwriting referral decision. The
 * underwriting_applications row carries the CURRENT outcome (what the W5-A
 * bind gate reads); this table carries the full history — who decided, why,
 * under which authority tier and guideline pack, and the maker/checker stage.
 * Rows are never updated or deleted.
 *
 * stage: 'single' (no maker-checker required) | 'maker' (first sign-off of a
 * maker-checker decision — does NOT flip the application) | 'checker'
 * (countersign of the referenced maker row — flips the application).
 */
export const uwReferralDecisions = pgTable(
  "uw_referral_decisions",
  {
    id: serial("id").primaryKey(),
    applicationId: integer("application_id").notNull(),
    applicationRef: varchar("application_ref", { length: 128 }).notNull(),
    decision: varchar("decision", { length: 24 }).notNull(), // approved | declined | info_requested
    stage: varchar("stage", { length: 16 }).default("single").notNull(), // single | maker | checker
    checkerOfDecisionId: integer("checker_of_decision_id"),
    reason: text("reason").notNull(),
    decidedBy: integer("decided_by").notNull(),
    decidedBySub: varchar("decided_by_sub", { length: 128 }).notNull(),
    authorityTier: varchar("authority_tier", { length: 32 }).notNull(),
    guidelinePackId: integer("guideline_pack_id"),
    finalPremium: numeric("final_premium", { precision: 15, scale: 2 }),
    loadingPct: numeric("loading_pct", { precision: 5, scale: 2 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    appIdx: index("uw_dec_app_idx").on(t.applicationId),
    decidedByIdx: index("uw_dec_by_idx").on(t.decidedBy),
    checkerOfIdx: index("uw_dec_checker_of_idx").on(t.checkerOfDecisionId),
  })
);
export type UwReferralDecisionRow = typeof uwReferralDecisions.$inferSelect;
export type InsertUwReferralDecisionRow = typeof uwReferralDecisions.$inferInsert;

// ─── UW Auto-Cession Queue (treaty-retention outbox) ─────────────────────────
/**
 * Durable outbox for automatic reinsurance cessions triggered when an
 * approved application exceeds treaty retention (W5-C item 5, links the
 * W3-B cession engine in server/journey-activities.ts). Approval never
 * blocks on reinsurer/TigerBeetle availability: the transfer is attempted
 * and failures land here as status='failed' with last_error, surfaced via
 * fluvio event + audit log (fail-loud, retryable by reconciliation).
 */
export const uwCessionQueue = pgTable(
  "uw_cession_queue",
  {
    id: serial("id").primaryKey(),
    cessionRef: varchar("cession_ref", { length: 128 }).notNull(),
    applicationId: integer("application_id"),
    policyId: integer("policy_id"),
    treatyId: integer("treaty_id").notNull(),
    coverageType: varchar("coverage_type", { length: 32 }),
    sumInsured: numeric("sum_insured", { precision: 18, scale: 2 }).notNull(),
    retentionLimit: numeric("retention_limit", { precision: 18, scale: 2 }).notNull(),
    cessionAmount: numeric("cession_amount", { precision: 18, scale: 2 }).notNull(),
    cessionPremium: numeric("cession_premium", { precision: 18, scale: 2 }).notNull(),
    cessionPercentage: numeric("cession_percentage", { precision: 7, scale: 2 }).notNull(),
    status: varchar("status", { length: 16 }).default("pending").notNull(), // pending | completed | failed
    attempts: integer("attempts").default(0).notNull(),
    lastError: text("last_error"),
    tbTransferId: varchar("tb_transfer_id", { length: 128 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    processedAt: timestamp("processed_at"),
  },
  (t) => ({
    refIdx: uniqueIndex("uw_cession_ref_idx").on(t.cessionRef),
    statusIdx: index("uw_cession_status_idx").on(t.status),
    appIdx: index("uw_cession_app_idx").on(t.applicationId),
  })
);
export type UwCessionQueueRow = typeof uwCessionQueue.$inferSelect;
export type InsertUwCessionQueueRow = typeof uwCessionQueue.$inferInsert;

// ─── Quote Rating Stages (6-stage rating persistence, W25) ───────────────────
/**
 * W25 (2026-12-04): Each of the 6 rating pipeline stages is persisted per
 * quote — base rate, factor loadings, experience/credibility, expense/profit
 * load, discounts, final premium. Honest rows: each stage records its inputs
 * and output so the computation is reproducible from stored data (spec U10).
 */
export const quoteRatingStages = pgTable(
  "quote_rating_stages",
  {
    id: serial("id").primaryKey(),
    quoteId: integer("quote_id").notNull(),
    stageNumber: integer("stage_number").notNull(), // 1..6
    stageName: varchar("stage_name", { length: 32 }).notNull(),
    inputJson: jsonb("input_json").notNull(),
    outputAmount: numeric("output_amount", { precision: 18, scale: 2 }).notNull(),
    computedAt: timestamp("computed_at").defaultNow().notNull(),
  },
  (t) => ({
    quoteStageIdx: uniqueIndex("qrs_quote_stage_idx").on(t.quoteId, t.stageNumber),
    quoteIdx: index("qrs_quote_idx").on(t.quoteId),
  })
);
export type QuoteRatingStageRow = typeof quoteRatingStages.$inferSelect;
export type InsertQuoteRatingStageRow = typeof quoteRatingStages.$inferInsert;

// ─── Pricing Override Sign-offs (W25 pricing governance) ─────────────────────
/**
 * W25 (2026-12-04): When a quote's premium deviates from the rating-engine
 * output, an underwriter sign-off is required before bind. This table records
 * who approved the deviation, why, and when — the durable record the bind
 * gate reads (fail-closed: no row = bind denied for deviated premium).
 */
export const pricingOverrideSignoffs = pgTable(
  "pricing_override_signoffs",
  {
    id: serial("id").primaryKey(),
    quoteId: integer("quote_id").notNull().unique(),
    ratingEnginePremium: numeric("rating_engine_premium", { precision: 18, scale: 2 }).notNull(),
    approvedPremium: numeric("approved_premium", { precision: 18, scale: 2 }).notNull(),
    deviationPct: numeric("deviation_pct", { precision: 7, scale: 2 }).notNull(),
    reason: text("reason").notNull(),
    approvedBy: integer("approved_by").notNull(),
    approvedByTier: varchar("approved_by_tier", { length: 32 }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    quoteIdx: index("pos_quote_idx").on(t.quoteId),
    approvedByIdx: index("pos_approved_by_idx").on(t.approvedBy),
  })
);
export type PricingOverrideSignoffRow = typeof pricingOverrideSignoffs.$inferSelect;
export type InsertPricingOverrideSignoffRow = typeof pricingOverrideSignoffs.$inferInsert;

// ─── UW Appetite Rules (appetite-as-data, W25) ────────────────────────────────
/**
 * W25 (2026-12-04): Underwriting appetite rules as data — per-LoB rules that
 * drive accept/reject/refer decisions. The decision path reads this table;
 * unknown class = REFER (fail-closed, never auto-accept). Replaces any
 * hardcoded accept/reject lists in the UW decision path.
 */
export const uwAppetiteRules = pgTable(
  "uw_appetite_rules",
  {
    id: serial("id").primaryKey(),
    coverageType: varchar("coverage_type", { length: 32 }).notNull(),
    ruleClass: varchar("rule_class", { length: 64 }).notNull(), // e.g. "vehicle_age", "flood_zone"
    conditionField: varchar("condition_field", { length: 64 }).notNull(), // field name in risk factors
    conditionOp: varchar("condition_op", { length: 16 }).notNull(), // eq | ne | gt | gte | lt | lte | in
    conditionValue: text("condition_value").notNull(), // JSON-serialised comparator
    decision: varchar("decision", { length: 16 }).notNull(), // accept | reject | refer
    priority: integer("priority").default(100).notNull(), // lower = evaluated first
    isActive: boolean("is_active").default(true).notNull(),
    reasonTemplate: text("reason_template"), // human-readable rationale template
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    lobClassIdx: index("uar_lob_class_idx").on(t.coverageType, t.ruleClass),
    activeIdx: index("uar_active_idx").on(t.coverageType, t.isActive, t.priority),
  })
);
export type UwAppetiteRuleRow = typeof uwAppetiteRules.$inferSelect;
export type InsertUwAppetiteRuleRow = typeof uwAppetiteRules.$inferInsert;

// ─── W32 (2026-12-03): claim_stp_decisions — persisted STP routing ──────────
// One row per STP routing decision: the resolved tier config, fraud score and
// claimed amount at decision time. Feeds the J24 STP analytics loop and the
// gold_claim_outcomes training set. Paired with migration
// drizzle/0125_w32_model_monitoring.sql.
export const claimStpDecisions = pgTable(
  "claim_stp_decisions",
  {
    id: serial("id").primaryKey(),
    claimId: integer("claim_id").notNull(),
    productId: integer("product_id"),
    route: varchar("route", { length: 16 }).notNull(), // auto | staff_queue
    tierConfigId: integer("tier_config_id"), // resolved claim_stp_tiers.id (null when none matched)
    fraudScore: numeric("fraud_score"),
    claimedAmount: numeric("claimed_amount").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    claimIdx: index("csd_claim_idx").on(t.claimId),
    tierIdx: index("csd_tier_idx").on(t.tierConfigId, t.createdAt),
  })
);
export type ClaimStpDecisionRow = typeof claimStpDecisions.$inferSelect;
export type InsertClaimStpDecisionRow = typeof claimStpDecisions.$inferInsert;
