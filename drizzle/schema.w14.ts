/**
 * schema.w14.ts — W14 sidecar (2026-12-02)
 *
 * Spec-alignment core: public claims dashboard, declinature taxonomy,
 * clause-14 capture machinery. Tables live here; re-exported from
 * schema.ts tail so the lead-merge is a minimal append.
 *
 * Design authority: §07 dashboard, §12 declinature, §13 clause-14.
 * 2026-12-02 W14: fail-closed on funds/authz/identity; money in exact
 * kobo integers; NDPR PII minimization (token refs only, never raw
 * NIN/BVN); caller-tenant scoping.
 */
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

// §07 — Public Claims Dashboard snapshot table
export const dashboardMetrics = pgTable(
  "dashboard_metrics",
  {
    id: serial("id").primaryKey(),
    weekEnding: date("week_ending").notNull(),
    methodologyVersion: varchar("methodology_version", { length: 16 }).notNull(),
    d1ClaimsReceived: integer("d1_claims_received").notNull(),
    d2ClaimsPaidCount: integer("d2_claims_paid_count").notNull(),
    d3ClaimsPaidValueKobo: bigint("d3_claims_paid_value_kobo", { mode: "number" }).notNull(),
    d4MedianDaysToPayment: numeric("d4_median_days_to_payment", { precision: 6, scale: 2 }).notNull(),
    d5PctInsidePromise: numeric("d5_pct_inside_promise", { precision: 5, scale: 2 }),
    d6OpenClaimsOver30d: integer("d6_open_claims_over_30d").notNull(),
    sampleSizeFlag: boolean("sample_size_flag").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    refreshedAt: timestamp("refreshed_at").defaultNow().notNull(),
  },
  t => ({
    weekEndingUnique: uniqueIndex("dashboard_metrics_week_ending_uidx").on(t.weekEnding),
  })
);
export type DashboardMetricRow = typeof dashboardMetrics.$inferSelect;
export type InsertDashboardMetricRow = typeof dashboardMetrics.$inferInsert;

// §12 — Declinature Taxonomy
export const declinatureFamilyEnum = pgEnum("declinature_family", [
  "C", "D", "E", "F", "L", "U",
]);

export const declinatureCodes = pgTable(
  "declinature_codes",
  {
    id: serial("id").primaryKey(),
    code: varchar("code", { length: 8 }).notNull().unique(),
    family: declinatureFamilyEnum("family").notNull(),
    description: text("description").notNull(),
    entersD7Denominator: boolean("enters_d7_denominator").notNull(),
    customerRightOfAppeal: boolean("customer_right_of_appeal").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  }
);
export type DeclinatureCodeRow = typeof declinatureCodes.$inferSelect;
export type InsertDeclinatureCodeRow = typeof declinatureCodes.$inferInsert;

export const claimDeclines = pgTable(
  "claim_declines",
  {
    id: serial("id").primaryKey(),
    claimId: integer("claim_id").notNull().unique(),
    primaryCode: varchar("primary_code", { length: 8 }).notNull(),
    secondaryCode1: varchar("secondary_code_1", { length: 8 }),
    secondaryCode2: varchar("secondary_code_2", { length: 8 }),
    codedBy: integer("coded_by").notNull(),
    secondCoder: integer("second_coder"),
    amountKobo: bigint("amount_kobo", { mode: "number" }).notNull(),
    customerVisibleAt: timestamp("customer_visible_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  t => ({
    claimIdx: uniqueIndex("claim_declines_claim_uidx").on(t.claimId),
    primaryCodeIdx: index("claim_declines_primary_code_idx").on(t.primaryCode),
    codedByIdx: index("claim_declines_coded_by_idx").on(t.codedBy),
  })
);
export type ClaimDeclineRow = typeof claimDeclines.$inferSelect;
export type InsertClaimDeclineRow = typeof claimDeclines.$inferInsert;

// §13 — Clause-14 Machinery
export const policyCaptures = pgTable(
  "policy_captures",
  {
    id: serial("id").primaryKey(),
    // At least one of policyId or quoteId must be set (enforced in code).
    // quoteId is used for pre-bind capture (point of sale); policyId is
    // back-filled after bind.
    policyId: integer("policy_id"),
    quoteId: integer("quote_id"),
    verifiedMobile: varchar("verified_mobile", { length: 20 }),
    ninBvnTokenRef: varchar("nin_bvn_token_ref", { length: 256 }),
    imeiSerial: varchar("imei_serial", { length: 64 }),
    itemPhotoRef: varchar("item_photo_ref", { length: 512 }),
    geoLat: numeric("geo_lat", { precision: 10, scale: 8 }),
    geoLng: numeric("geo_lng", { precision: 11, scale: 8 }),
    capturedAt: timestamp("captured_at"),
    agentTerminalId: varchar("agent_terminal_id", { length: 64 }),
    captureComplete: boolean("capture_complete").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    policyIdx: uniqueIndex("policy_captures_policy_uidx").on(t.policyId),
    quoteIdx: uniqueIndex("policy_captures_quote_uidx").on(t.quoteId),
  })
);
export type PolicyCaptureRow = typeof policyCaptures.$inferSelect;
export type InsertPolicyCaptureRow = typeof policyCaptures.$inferInsert;

export const partnerStpMonthly = pgTable(
  "partner_stp_monthly",
  {
    id: serial("id").primaryKey(),
    partnerId: integer("partner_id").notNull(),
    yearMonth: varchar("year_month", { length: 7 }).notNull(),
    claimsDecided: integer("claims_decided").notNull(),
    claimsPaidWithoutHumanTouch: integer("claims_paid_without_human_touch").notNull(),
    stpRatePct: numeric("stp_rate_pct", { precision: 5, scale: 2 }).notNull(),
    captureFailures: integer("capture_failures").notNull(),
    captureAccuracyPct: numeric("capture_accuracy_pct", { precision: 5, scale: 2 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  t => ({
    partnerMonthUnique: uniqueIndex("partner_stp_monthly_partner_month_uidx").on(t.partnerId, t.yearMonth),
    yearMonthIdx: index("partner_stp_monthly_year_month_idx").on(t.yearMonth),
  })
);
export type PartnerStpMonthlyRow = typeof partnerStpMonthly.$inferSelect;
export type InsertPartnerStpMonthlyRow = typeof partnerStpMonthly.$inferInsert;

export const partnerStpLadder = pgTable(
  "partner_stp_ladder",
  {
    id: serial("id").primaryKey(),
    partnerId: integer("partner_id").notNull().unique(),
    stpRate2mAvg: numeric("stp_rate_2m_avg", { precision: 5, scale: 2 }),
    commissionAdjustment: varchar("commission_adjustment", { length: 16 }).notNull().default("none"),
    bindingSuspended: boolean("binding_suspended").notNull().default(false),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  }
);
export type PartnerStpLadderRow = typeof partnerStpLadder.$inferSelect;
export type InsertPartnerStpLadderRow = typeof partnerStpLadder.$inferInsert;
