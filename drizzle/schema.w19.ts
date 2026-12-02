import { pgTable, serial, integer, varchar, text, jsonb, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";

export const partnerTypePacks = pgTable("partner_type_packs", {
  id: serial("id").primaryKey(), partnerType: varchar("partner_type", { length: 32 }).notNull().unique(),
  category: varchar("category", { length: 32 }).notNull(), displayName: varchar("display_name", { length: 128 }).notNull(),
  requiredDocs: jsonb("required_docs").notNull().default([]), captureFields: jsonb("capture_fields").notNull().default([]),
  defaultCommissionBps: integer("default_commission_bps").notNull().default(500), licenseAuthorities: jsonb("license_authorities").notNull().default([]),
  serviceCapabilities: jsonb("service_capabilities").notNull().default([]), onboardingNotes: text("onboarding_notes"),
  active: boolean("active").notNull().default(true), createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ typeIdx: index("partner_type_pack_type_idx").on(t.partnerType), catIdx: index("partner_type_pack_cat_idx").on(t.category) }));
export type PartnerTypePack = typeof partnerTypePacks.$inferSelect;

export const bankMandates = pgTable("bank_mandates", {
  id: serial("id").primaryKey(), partnerId: integer("partner_id").notNull(), customerId: integer("customer_id").notNull(),
  policyId: integer("policy_id"), bvnTokenRef: varchar("bvn_token_ref", { length: 128 }).notNull(),
  accountNumberTail: varchar("account_number_tail", { length: 4 }), bankCode: varchar("bank_code", { length: 8 }).notNull(),
  status: varchar("status", { length: 32 }).notNull().default("pending"), idempotencyKey: varchar("idempotency_key", { length: 64 }).notNull().unique(),
  providerRef: varchar("provider_ref", { length: 128 }), confirmedAt: timestamp("confirmed_at"), revokedAt: timestamp("revoked_at"),
  revokeReason: text("revoke_reason"), metadata: jsonb("metadata").notNull().default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(), updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ partnerIdx: index("bank_mandate_partner_idx").on(t.partnerId), customerIdx: index("bank_mandate_customer_idx").on(t.customerId), statusIdx: index("bank_mandate_status_idx").on(t.status) }));
export type BankMandate = typeof bankMandates.$inferSelect;

export const bordereauxRuns = pgTable("bordereaux_runs", {
  id: serial("id").primaryKey(), partnerId: integer("partner_id").notNull(), periodStart: timestamp("period_start").notNull(),
  periodEnd: timestamp("period_end").notNull(), status: varchar("status", { length: 32 }).notNull().default("generating"),
  policyCount: integer("policy_count").notNull().default(0), claimCount: integer("claim_count").notNull().default(0),
  totalPremiumKobo: integer("total_premium_kobo").notNull().default(0), totalClaimKobo: integer("total_claim_kobo").notNull().default(0),
  csvVaultRef: varchar("csv_vault_ref", { length: 256 }), generatedBy: integer("generated_by"), generatedAt: timestamp("generated_at"),
  errorMessage: text("error_message"), createdAt: timestamp("created_at").defaultNow().notNull(), updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ partnerPeriodIdx: uniqueIndex("bordereaux_partner_period_idx").on(t.partnerId, t.periodStart), partnerIdx: index("bordereaux_partner_idx").on(t.partnerId) }));
export type BordereauxRun = typeof bordereauxRuns.$inferSelect;

export const walletMandates = pgTable("wallet_mandates", {
  id: serial("id").primaryKey(), partnerId: integer("partner_id").notNull(), customerId: integer("customer_id").notNull(),
  policyId: integer("policy_id"), walletProvider: varchar("wallet_provider", { length: 32 }).notNull(),
  walletIdHash: varchar("wallet_id_hash", { length: 64 }).notNull(), status: varchar("status", { length: 32 }).notNull().default("pending"),
  idempotencyKey: varchar("idempotency_key", { length: 64 }).notNull().unique(), providerRef: varchar("provider_ref", { length: 128 }),
  createdAt: timestamp("created_at").defaultNow().notNull(), updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ partnerIdx: index("wallet_mandate_partner_idx").on(t.partnerId), customerIdx: index("wallet_mandate_customer_idx").on(t.customerId) }));
export type WalletMandate = typeof walletMandates.$inferSelect;

export const walletTransactions = pgTable("wallet_transactions", {
  id: serial("id").primaryKey(), mandateId: integer("mandate_id").notNull(), partnerId: integer("partner_id").notNull(),
  providerTxId: varchar("provider_tx_id", { length: 128 }).notNull().unique(), amountKobo: integer("amount_kobo").notNull(),
  revenueShareKobo: integer("revenue_share_kobo").notNull().default(0), platformFeeKobo: integer("platform_fee_kobo").notNull().default(0),
  netPremiumKobo: integer("net_premium_kobo").notNull().default(0), status: varchar("status", { length: 32 }).notNull().default("pending"),
  webhookReceivedAt: timestamp("webhook_received_at"), settledAt: timestamp("settled_at"), metadata: jsonb("metadata").notNull().default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(), updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ mandateIdx: index("wallet_tx_mandate_idx").on(t.mandateId), partnerIdx: index("wallet_tx_partner_idx").on(t.partnerId) }));
export type WalletTransaction = typeof walletTransactions.$inferSelect;

export const verificationResults = pgTable("verification_results", {
  id: serial("id").primaryKey(), verificationType: varchar("verification_type", { length: 32 }).notNull(),
  subjectRefHash: varchar("subject_ref_hash", { length: 64 }).notNull(), status: varchar("status", { length: 32 }).notNull(),
  provider: varchar("provider", { length: 32 }).notNull(), providerRef: varchar("provider_ref", { length: 128 }),
  nameMatchScore: integer("name_match_score"), verifiedAt: timestamp("verified_at"), reviewReason: text("review_reason"),
  metadata: jsonb("metadata").notNull().default({}), createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ typeHashIdx: uniqueIndex("verification_type_hash_idx").on(t.verificationType, t.subjectRefHash), typeIdx: index("verification_type_idx").on(t.verificationType), statusIdx: index("verification_status_idx").on(t.status) }));
export type VerificationResult = typeof verificationResults.$inferSelect;

export const telcoMandates = pgTable("telco_mandates", {
  id: serial("id").primaryKey(), partnerId: integer("partner_id").notNull(), customerId: integer("customer_id").notNull(),
  policyId: integer("policy_id"), msisdnHash: varchar("msisdn_hash", { length: 64 }).notNull(), carrier: varchar("carrier", { length: 16 }).notNull(),
  status: varchar("status", { length: 32 }).notNull().default("pending"), idempotencyKey: varchar("idempotency_key", { length: 64 }).notNull().unique(),
  providerRef: varchar("provider_ref", { length: 128 }), createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ partnerIdx: index("telco_mandate_partner_idx").on(t.partnerId), customerIdx: index("telco_mandate_customer_idx").on(t.customerId) }));
export type TelcoMandate = typeof telcoMandates.$inferSelect;

export const groupSchemes = pgTable("group_schemes", {
  id: serial("id").primaryKey(), tenantId: integer("tenant_id"), schemeName: varchar("scheme_name", { length: 256 }).notNull(),
  schemeType: varchar("scheme_type", { length: 32 }).notNull(), partnerId: integer("partner_id").notNull(),
  productId: integer("product_id").notNull(), masterPolicyNumber: varchar("master_policy_number", { length: 32 }).unique(),
  premiumPerMemberKobo: integer("premium_per_member_kobo").notNull(), totalMembers: integer("total_members").notNull().default(0),
  totalPremiumKobo: integer("total_premium_kobo").notNull().default(0), debitMandateActive: boolean("debit_mandate_active").notNull().default(false),
  status: varchar("status", { length: 32 }).notNull().default("draft"), createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(), updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ partnerIdx: index("group_scheme_partner_idx").on(t.partnerId), typeIdx: index("group_scheme_type_idx").on(t.schemeType), statusIdx: index("group_scheme_status_idx").on(t.status) }));
export type GroupScheme = typeof groupSchemes.$inferSelect;

export const groupSchemeMembers = pgTable("group_scheme_members", {
  id: serial("id").primaryKey(), schemeId: integer("scheme_id").notNull(), fullName: varchar("full_name", { length: 256 }).notNull(),
  // 2026-12-02 W19: NDPR PII minimization — NEVER store raw MSISDN.
  // msisdnHash = SHA-256(raw), msisdnLast4 = last-4 for admin display,
  // msisdnEncrypted = AES-GCM encrypted via encryptPii for telco billing CSV generation.
  msisdnHash: varchar("msisdn_hash", { length: 64 }).notNull(),
  msisdnLast4: varchar("msisdn_last4", { length: 4 }),
  msisdnEncrypted: varchar("msisdn_encrypted", { length: 512 }),
  email: varchar("email", { length: 128 }), employeeId: varchar("employee_id", { length: 32 }),
  ninHash: varchar("nin_hash", { length: 64 }), bvnHash: varchar("bvn_hash", { length: 64 }),
  verificationStatus: varchar("verification_status", { length: 32 }).notNull().default("pending"), policyId: integer("policy_id"),
  premiumKobo: integer("premium_kobo").notNull().default(0), rowHash: varchar("row_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(), updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, t => ({ schemeIdx: index("group_member_scheme_idx").on(t.schemeId), rowHashIdx: uniqueIndex("group_member_row_hash_idx").on(t.schemeId, t.rowHash), phoneIdx: index("group_member_phone_idx").on(t.schemeId, t.msisdnLast4) }));
export type GroupSchemeMember = typeof groupSchemeMembers.$inferSelect;
