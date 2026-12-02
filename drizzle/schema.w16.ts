/**
 * schema.w16.ts — W16 PUBLIC LLM ADVISOR (2026-12-02 W16)
 *
 * Leads table: NDPR-minimal prospect capture.
 * Sidecar pattern matching schema.w11.ts; re-exported from schema.ts tail.
 */
import {
  pgTable,
  serial,
  varchar,
  boolean,
  timestamp,
  pgEnum,
  index,
} from "drizzle-orm/pg-core";

// ─── Lead source enum ───────────────────────────────────────────────────────
export const leadSourceEnum = pgEnum("lead_source", [
  "advisor",
  "estimate",
  "landing",
]);

// ─── Leads table ────────────────────────────────────────────────────────────
/**
 * NDPR PII minimization (2026-12-02 W16):
 *   - Minimal fields only: name, phone, product_interest, source, locale,
 *     created_at, consent.
 *   - NO free-text storage (no notes, no address, no email).
 *   - consent is REQUIRED true; rows without consent are never inserted.
 *   - phone is stored normalized (no spaces/dashes) for deduplication.
 */
export const leads = pgTable(
  "leads",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 128 }).notNull(),
    phone: varchar("phone", { length: 20 }).notNull(),
    productInterest: varchar("product_interest", { length: 64 }).notNull(),
    source: leadSourceEnum("source").notNull(),
    locale: varchar("locale", { length: 8 }).notNull().default("en"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    consent: boolean("consent").notNull(),
  },
  t => ({
    phoneIdx: index("leads_phone_idx").on(t.phone),
    sourceIdx: index("leads_source_idx").on(t.source),
    productIdx: index("leads_product_idx").on(t.productInterest),
    createdIdx: index("leads_created_idx").on(t.createdAt),
  })
);

export type Lead = typeof leads.$inferSelect;
export type InsertLead = typeof leads.$inferInsert;
