/**
 * schema.w10a.ts — W10-A (2026-12-01) Product Rollout Governance +
 * Cyber Risk Appraisal tables.
 *
 * Standalone schema sidecar, following the schema.uw.ts (W5-C) pattern.
 * Tables are re-exported via a dated tail block in drizzle/schema.ts at merge
 * time. NO name collisions with existing schema chain (verified 2026-12-01:
 * the `pr_` and `cra_` prefixes are unused elsewhere).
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

// ─── Product Rollout ─────────────────────────────────────────────────────────

/**
 * Current state of a product in the rollout lifecycle.
 * One row per product (the latest is the canonical state); the full
 * history lives in product_rollout_events.
 */
export const productRolloutStates = pgTable(
  "product_rollout_states",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id").notNull(),
    state: varchar("state", { length: 16 }).notNull(), // draft | filing | pilot | active | suspended | retired
    stateChangedBy: integer("state_changed_by"),
    reason: text("reason"),
    // Pilot phase guardrails (kobo = exact-kobo, never float)
    pilotMaxPolicies: integer("pilot_max_policies"),
    pilotMaxSumInsuredKobo: numeric("pilot_max_sum_insured_kobo", { precision: 18, scale: 0 }),
    // For activateGA: the loss-ratio report id that satisfied the gate.
    pilotLossRatioReportId: integer("pilot_loss_ratio_report_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    productIdx: uniqueIndex("pr_state_product_idx").on(t.productId),
    stateIdx: index("pr_state_state_idx").on(t.state),
  })
);
export type ProductRolloutStateRow = typeof productRolloutStates.$inferSelect;
export type InsertProductRolloutStateRow = typeof productRolloutStates.$inferInsert;

/**
 * Append-only state-transition event log (audit trail, never updated/deleted).
 */
export const productRolloutEvents = pgTable(
  "product_rollout_events",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id").notNull(),
    fromState: varchar("from_state", { length: 16 }).notNull(),
    toState: varchar("to_state", { length: 16 }).notNull(),
    changedBy: integer("changed_by"),
    reason: text("reason").notNull(),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    productIdx: index("pr_event_product_idx").on(t.productId),
    changedByIdx: index("pr_event_by_idx").on(t.changedBy),
  })
);
export type ProductRolloutEventRow = typeof productRolloutEvents.$inferSelect;
export type InsertProductRolloutEventRow = typeof productRolloutEvents.$inferInsert;

/**
 * Per-product evidence checklist. Items are seeded by productType at
 * initiateRollout; each item must be satisfied before the next state
 * transition. satisfied=true is attested by a staff member with evidence_ref.
 */
export const productRolloutChecklist = pgTable(
  "product_rollout_checklist",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id").notNull(),
    itemKey: varchar("item_key", { length: 64 }).notNull(),
    label: text("label").notNull(),
    satisfied: boolean("satisfied").default(false).notNull(),
    evidenceRef: varchar("evidence_ref", { length: 256 }),
    satisfiedBy: integer("satisfied_by"),
    satisfiedAt: timestamp("satisfied_at"),
    requiredForStates: varchar("required_for_states", { length: 64 }).notNull(), // comma-separated e.g. "filing,pilot"
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    productItemIdx: uniqueIndex("pr_check_product_item_idx").on(t.productId, t.itemKey),
  })
);
export type ProductRolloutChecklistRow = typeof productRolloutChecklist.$inferSelect;
export type InsertProductRolloutChecklistRow = typeof productRolloutChecklist.$inferInsert;

// ─── Cyber Risk Assessment ───────────────────────────────────────────────────

/**
 * Organization cyber-risk posture assessment.
 * One row per (tenant, application_ref). Versioned questionnaire answers
 * produce deterministic section scores, overall score and tier.
 */
export const cyberRiskAssessments = pgTable(
  "cyber_risk_assessments",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id").notNull(),
    applicationRef: varchar("application_ref", { length: 128 }).notNull(),
    organizationName: varchar("organization_name", { length: 256 }).notNull(),
    // Questionnaire answers: keyed by section_question, value is the chosen option index.
    answers: jsonb("answers").notNull(),
    // Section scores: keyed by section name, value 0-100.
    sectionScores: jsonb("section_scores"),
    overallScore: numeric("overall_score", { precision: 6, scale: 2 }),
    riskTier: varchar("risk_tier", { length: 16 }), // low | medium | high | critical
    assessedBy: integer("assessed_by"),
    assessedAt: timestamp("assessed_at"),
    // Version of the questionnaire model that produced the scores.
    questionnaireVersion: varchar("questionnaire_version", { length: 32 }).notNull(),
    // Durable: a high/critical assessment that resulted in a UW referral row.
    referralApplicationId: integer("referral_application_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    tenantAppIdx: uniqueIndex("cra_tenant_app_idx").on(t.tenantId, t.applicationRef),
    tierIdx: index("cra_tier_idx").on(t.riskTier),
  })
);
export type CyberRiskAssessmentRow = typeof cyberRiskAssessments.$inferSelect;
export type InsertCyberRiskAssessmentRow = typeof cyberRiskAssessments.$inferInsert;

// ─── W40 (2026-12-04): cyber surface scans ──────────────────────────────────
// Measured external posture per assessment domain. See migration
// 0129_w40_cyber_verification.sql. The questionnaire is self-reported; this
// table is the objective counter-evidence.
export const cyberSurfaceScans = pgTable(
  "cyber_surface_scans",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id").notNull(),
    assessmentId: integer("assessment_id")
      .notNull()
      .references(() => cyberRiskAssessments.id),
    domain: varchar("domain", { length: 253 }).notNull(),
    status: varchar("status", { length: 16 }).notNull(), // completed | partial | failed
    measuredScore: numeric("measured_score", { precision: 6, scale: 2 }),
    checks: jsonb("checks").notNull(),
    contradictions: jsonb("contradictions").notNull().default([]),
    scannerVersion: varchar("scanner_version", { length: 32 }).notNull(),
    scannedAt: timestamp("scanned_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    assessmentIdx: index("css_assessment_idx").on(t.assessmentId, t.scannedAt),
    tenantDomainIdx: index("css_tenant_domain_idx").on(t.tenantId, t.domain),
  })
);
export type CyberSurfaceScanRow = typeof cyberSurfaceScans.$inferSelect;
export type InsertCyberSurfaceScanRow = typeof cyberSurfaceScans.$inferInsert;

// ─── 2026-12-04 (W41): health provider billing fraud ─────────────────────────
// Mirrors drizzle/0130_w41_provider_billing_fraud.sql exactly.

export const providerPreauths = pgTable(
  "provider_preauths",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id").notNull().default(0),
    preAuthRef: varchar("pre_auth_ref", { length: 64 }).notNull().unique(),
    providerCode: varchar("provider_code", { length: 64 }).notNull(),
    serviceCode: varchar("service_code", { length: 64 }).notNull(),
    memberRef: varchar("member_ref", { length: 128 }),
    quotedPrice: numeric("quoted_price", { precision: 18, scale: 2 }).notNull(),
    currency: varchar("currency", { length: 8 }).notNull().default("NGN"),
    tariffId: integer("tariff_id"),
    notes: text("notes"),
    status: varchar("status", { length: 16 }).notNull().default("submitted"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    providerIdx: index("pp_provider_idx").on(t.providerCode, t.createdAt),
    memberIdx: index("pp_member_idx").on(t.memberRef, t.createdAt),
  })
);
export type ProviderPreauthRow = typeof providerPreauths.$inferSelect;
export type InsertProviderPreauthRow = typeof providerPreauths.$inferInsert;

export const providerBillingAlerts = pgTable(
  "provider_billing_alerts",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id").notNull().default(0),
    providerCode: varchar("provider_code", { length: 64 }).notNull(),
    claimId: integer("claim_id").notNull(),
    alertType: varchar("alert_type", { length: 32 }).notNull(),
    severity: varchar("severity", { length: 8 }).notNull(), // high | medium
    detail: jsonb("detail").notNull().default({}),
    status: varchar("status", { length: 16 }).notNull().default("open"), // open | reviewed | dismissed
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    // Partial unique index dedupes repeat assessments (see migration 0130).
    providerIdx: index("pba_provider_idx").on(t.providerCode, t.createdAt),
  })
);
export type ProviderBillingAlertRow = typeof providerBillingAlerts.$inferSelect;
export type InsertProviderBillingAlertRow = typeof providerBillingAlerts.$inferInsert;

// ─── W46 (2026-12-05): support intake events — omnichannel dedupe ledger ───
export const supportIntakeEvents = pgTable(
  "support_intake_events",
  {
    id: serial("id").primaryKey(),
    channel: varchar("channel", { length: 16 }).notNull(), // whatsapp | sms | voice | ussd | web
    externalRef: varchar("external_ref", { length: 128 }).notNull(),
    dedupeRef: varchar("dedupe_ref", { length: 160 }).notNull(),
    phone: varchar("phone", { length: 32 }).notNull(),
    senderName: varchar("sender_name", { length: 128 }),
    content: text("content").notNull(),
    sessionId: integer("session_id").notNull(),
    status: varchar("status", { length: 16 }).notNull().default("received"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    sessionIdx: index("sie_session_idx").on(t.sessionId),
    phoneIdx: index("sie_phone_idx").on(t.phone, t.createdAt),
    channelIdx: index("sie_channel_idx").on(t.channel, t.createdAt),
  })
);
export type SupportIntakeEventRow = typeof supportIntakeEvents.$inferSelect;
export type InsertSupportIntakeEventRow = typeof supportIntakeEvents.$inferInsert;

// ─── W49 (2026-12-05): chat canned responses — staff reply library ───────────
export const chatCannedResponses = pgTable(
  "chat_canned_responses",
  {
    id: serial("id").primaryKey(),
    title: varchar("title", { length: 128 }).notNull(),
    content: text("content").notNull(),
    createdBy: varchar("created_by", { length: 64 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    titleIdx: index("ccr_title_idx").on(t.title),
  })
);
export type ChatCannedResponseRow = typeof chatCannedResponses.$inferSelect;
export type InsertChatCannedResponseRow = typeof chatCannedResponses.$inferInsert;

// ─── W50 (2026-12-05): media evidence embeddings — stored embeddings ─────────
export const mediaEvidenceEmbeddings = pgTable(
  "media_evidence_embeddings",
  {
    id: serial("id").primaryKey(),
    claimId: integer("claim_id").notNull(),
    kind: varchar("kind", { length: 8 }).notNull(), // audio | video
    embedding: jsonb("embedding").notNull(),
    dim: integer("dim").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    claimIdx: index("mee_claim_idx").on(t.claimId, t.kind),
    createdIdx: index("mee_created_idx").on(t.createdAt),
  })
);
export type MediaEvidenceEmbeddingRow = typeof mediaEvidenceEmbeddings.$inferSelect;
export type InsertMediaEvidenceEmbeddingRow = typeof mediaEvidenceEmbeddings.$inferInsert;
