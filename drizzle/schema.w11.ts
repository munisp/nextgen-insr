/**
 * schema.w11.ts — W11 sidecar (2026-12-02)
 *
 * Automatic premium payment mandates (member_payment_mandates) and
 * auto-debit dunning rows (autopay_debits). Re-exported from schema.ts
 * tail fragment so the lead-merge is a 9-line addition.
 *
 * Tables:
 *   - member_payment_mandates: one active mandate per policy (partial unique).
 *   - autopay_debits: idempotent per premium (UNIQUE premium_id), retry schedule.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const mandateStatusEnum = pgEnum("mandate_status", [
  "active",
  "paused",
  "cancelled",
]);

export const debitStatusEnum = pgEnum("debit_status", [
  "pending",
  "succeeded",
  "failed",
  // W13 (2026-12-02): gateway charged but the TigerBeetle/credit leg did not
  // complete — the retry pass resumes WITHOUT re-charging the member's card.
  "deferred",
]);

export const memberPaymentMandates = pgTable(
  "member_payment_mandates",
  {
    id: serial("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 64 }),
    customerId: integer("customer_id").notNull(),
    policyId: integer("policy_id").notNull(),
    paystackAuthorizationCode: varchar("paystack_authorization_code", {
      length: 128,
    }).notNull(),
    cardLast4: varchar("card_last4", { length: 4 }),
    cardType: varchar("card_type", { length: 32 }),
    bankName: varchar("bank_name", { length: 128 }),
    status: mandateStatusEnum("status").notNull().default("active"),
    consentAt: timestamp("consent_at").notNull(),
    consentIp: varchar("consent_ip", { length: 64 }),
    consentVersion: varchar("consent_version", { length: 32 }).notNull(),
    cancelledAt: timestamp("cancelled_at"),
    cancelReason: text("cancel_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    activePolicyUnique: uniqueIndex("mpd_active_policy_unique")
      .on(t.policyId)
      .where(sql`${t.status} = 'active'`),
    customerIdx: index("mpd_customer_idx").on(t.customerId),
    policyIdx: index("mpd_policy_idx").on(t.policyId),
    statusIdx: index("mpd_status_idx").on(t.status),
  })
);

export type MemberPaymentMandate = typeof memberPaymentMandates.$inferSelect;
export type InsertMemberPaymentMandate =
  typeof memberPaymentMandates.$inferInsert;

export const autopayDebits = pgTable(
  "autopay_debits",
  {
    id: serial("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 64 }),
    mandateId: integer("mandate_id").notNull(),
    premiumId: integer("premium_id").notNull().unique(),
    amountKobo: bigint("amount_kobo", { mode: "number" }).notNull(),
    status: debitStatusEnum("status").notNull().default("pending"),
    gatewayReference: varchar("gateway_reference", { length: 128 }).unique(),
    // W13 (2026-12-02): TigerBeetle transfer id for the premium ledger leg
    // (migration 0114_w13_autopay_tb.sql).
    tbTransferId: varchar("tb_transfer_id", { length: 64 }),
    failureCode: varchar("failure_code", { length: 64 }),
    failureMessage: text("failure_message"),
    attemptNo: integer("attempt_no").notNull().default(1),
    nextRetryAt: timestamp("next_retry_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  t => ({
    mandateIdx: index("apd_mandate_idx").on(t.mandateId),
    premiumIdx: index("apd_premium_idx").on(t.premiumId),
    statusIdx: index("apd_status_idx").on(t.status),
    nextRetryIdx: index("apd_next_retry_idx")
      .on(t.nextRetryAt)
      .where(sql`${t.status} = 'failed'`),
    // W13 (2026-12-02): matches apd_tb_transfer_idx in 0114_w13_autopay_tb.sql.
    tbTransferIdx: index("apd_tb_transfer_idx")
      .on(t.tbTransferId)
      .where(sql`${t.tbTransferId} IS NOT NULL`),
  })
);

export type AutopayDebit = typeof autopayDebits.$inferSelect;
export type InsertAutopayDebit = typeof autopayDebits.$inferInsert;
