// schema.w10b.ts — 2026-12-01 (W10-B)
// Standalone fragment for the lead to merge into schema.ts (append-only).
// Mirrors drizzle/0109_w10b_partner_network.sql.

import { pgTable, serial, integer, varchar, text, jsonb, boolean, timestamp, index, uniqueIndex, check } from "drizzle-orm/pg-core";

export const partnerOrganizations = pgTable(
  "partner_organizations",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id"),
    type: varchar("type", { length: 32 }).notNull(),
    legalName: varchar("legal_name", { length: 256 }).notNull(),
    rcNumber: varchar("rc_number", { length: 64 }),
    licenseNumber: varchar("license_number", { length: 128 }).notNull(),
    licenseAuthority: varchar("license_authority", { length: 64 }).notNull(),
    address: text("address").notNull(),
    state: varchar("state", { length: 64 }).notNull(),
    lga: varchar("lga", { length: 128 }).notNull(),
    contact: jsonb("contact").notNull().default({}),
    status: varchar("status", { length: 32 }).notNull().default("pending"),
    vettingCaseId: integer("vetting_case_id"),
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    statusIdx: index("partner_org_status_idx").on(t.status),
    typeIdx: index("partner_org_type_idx").on(t.type),
    stateIdx: index("partner_org_state_idx").on(t.state),
    tenantIdx: index("partner_org_tenant_idx").on(t.tenantId),
  })
);
export type PartnerOrganization = typeof partnerOrganizations.$inferSelect;
export type InsertPartnerOrganization = typeof partnerOrganizations.$inferInsert;

export const partnerVettingCases = pgTable(
  "partner_vetting_cases",
  {
    id: serial("id").primaryKey(),
    partnerId: integer("partner_id").notNull(),
    state: varchar("state", { length: 32 }).notNull().default("draft"),
    checklist: jsonb("checklist").notNull().default([]),
    sanctionsScreenRef: varchar("sanctions_screen_ref", { length: 128 }),
    decisionBy: integer("decision_by"),
    decisionAt: timestamp("decision_at"),
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    partnerUniq: uniqueIndex("partner_vetting_cases_partner_uniq").on(t.partnerId),
  })
);
export type PartnerVettingCase = typeof partnerVettingCases.$inferSelect;

export const partnerDocuments = pgTable(
  "partner_documents",
  {
    id: serial("id").primaryKey(),
    partnerId: integer("partner_id").notNull(),
    docType: varchar("doc_type", { length: 32 }).notNull(),
    vaultRef: varchar("vault_ref", { length: 256 }).notNull(),
    verified: boolean("verified").notNull().default(false),
    verifiedBy: integer("verified_by"),
    verifiedAt: timestamp("verified_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    partnerIdx: index("partner_doc_partner_idx").on(t.partnerId),
  })
);
export type PartnerDocument = typeof partnerDocuments.$inferSelect;

export const partnerServiceCapabilities = pgTable(
  "partner_service_capabilities",
  {
    id: serial("id").primaryKey(),
    partnerId: integer("partner_id").notNull(),
    serviceCode: varchar("service_code", { length: 128 }).notNull(),
    serviceName: varchar("service_name", { length: 256 }).notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    partnerServiceUniq: uniqueIndex("partner_caps_partner_service_uniq").on(t.partnerId, t.serviceCode),
  })
);
export type PartnerServiceCapability = typeof partnerServiceCapabilities.$inferSelect;

export const medicalExamRequirements = pgTable(
  "medical_exam_requirements",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id"),
    coverageType: varchar("coverage_type", { length: 64 }),
    sumInsuredMin: text("sum_insured_min").notNull().default("0"),
    sumInsuredMax: text("sum_insured_max").notNull().default("999999999.99"),
    requiredTestCodes: jsonb("required_test_codes").notNull().default([]),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    productIdx: index("med_exam_req_product_idx").on(t.productId),
    covIdx: index("med_exam_req_cov_idx").on(t.coverageType),
  })
);
export type MedicalExamRequirement = typeof medicalExamRequirements.$inferSelect;

export const labOrders = pgTable(
  "lab_orders",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id"),
    applicationId: integer("application_id").notNull(),
    memberCustomerId: integer("member_customer_id").notNull(),
    labPartnerId: integer("lab_partner_id").notNull(),
    testCodes: jsonb("test_codes").notNull().default([]),
    status: varchar("status", { length: 32 }).notNull().default("issued"),
    issuedBy: integer("issued_by"),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    appIdx: index("lab_orders_app_idx").on(t.applicationId),
    labIdx: index("lab_orders_lab_idx").on(t.labPartnerId),
    statusIdx: index("lab_orders_status_idx").on(t.status),
  })
);
export type LabOrder = typeof labOrders.$inferSelect;

export const labResults = pgTable(
  "lab_results",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id").notNull(),
    receivedAt: timestamp("received_at").defaultNow().notNull(),
    resultSummary: jsonb("result_summary").notNull().default([]),
    documentVaultRef: varchar("document_vault_ref", { length: 256 }),
    verified: boolean("verified").notNull().default(false),
    verifiedBy: integer("verified_by"),
    verifiedAt: timestamp("verified_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    orderUniq: uniqueIndex("lab_results_order_uniq").on(t.orderId),
  })
);
export type LabResult = typeof labResults.$inferSelect;

export const repairEstimates = pgTable(
  "repair_estimates",
  {
    id: serial("id").primaryKey(),
    claimId: integer("claim_id").notNull(),
    partnerId: integer("partner_id").notNull(),
    items: jsonb("items").notNull().default([]),
    totalKobo: integer("total_kobo").notNull().default(0),
    status: varchar("status", { length: 32 }).notNull().default("submitted"),
    decidedBy: integer("decided_by"),
    decidedAt: timestamp("decided_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    claimIdx: index("repair_est_claim_idx").on(t.claimId),
    partnerIdx: index("repair_est_partner_idx").on(t.partnerId),
  })
);
export type RepairEstimate = typeof repairEstimates.$inferSelect;
