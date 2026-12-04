/**
 * groupSchemes.ts — 2026-12-04 (W35, Trust Dividend Rail 3): community
 * anchors. One policy issued to the association, one collection, one claims
 * contact — the structure that removes individual acquisition and individual
 * collection from micro-insurance. Premium is collected with dues.
 *
 * Dues collection writes a REAL transaction row per cycle (type
 * 'Insurance', matching the premium-collection convention) covering the
 * whole scheme in one debit — the association treasurer pays once for N
 * members.
 */
import { sql } from "drizzle-orm";

import type { getDb } from "../db";

type SchemeDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface CreateSchemeInput {
  associationName: string;
  associationType: "market" | "transport" | "cooperative" | "faith" | "campus";
  state?: string;
  productCode: string;
  premiumPerMemberKobo: number;
  collectionCadence?: "weekly" | "monthly" | "with_dues";
  claimsContactName?: string;
  claimsContactPhone?: string;
}

export async function createGroupScheme(db: SchemeDb, input: CreateSchemeInput): Promise<number> {
  const ins = await db.execute(sql`
    INSERT INTO association_schemes
      (association_name, association_type, state, product_code,
       premium_per_member_kobo, collection_cadence,
       claims_contact_name, claims_contact_phone, status)
    VALUES
      (${input.associationName}, ${input.associationType}, ${input.state ?? null},
       ${input.productCode}, ${input.premiumPerMemberKobo.toString()},
       ${input.collectionCadence ?? "monthly"},
       ${input.claimsContactName ?? null}, ${input.claimsContactPhone ?? null}, 'active')
    RETURNING id
  `);
  return Number((ins.rows[0] as Record<string, unknown>).id);
}

/** Enroll a member into the scheme register. Idempotent per (scheme, customer). */
export async function enrollSchemeMember(
  db: SchemeDb,
  schemeId: number,
  customerId: number,
  memberRef?: string,
): Promise<{ enrolled: boolean }> {
  const ins = await db.execute(sql`
    INSERT INTO association_scheme_members (scheme_id, customer_id, member_ref, status)
    VALUES (${schemeId}, ${customerId}, ${memberRef ?? null}, 'active')
    ON CONFLICT (scheme_id, customer_id) DO NOTHING
    RETURNING id
  `);
  return { enrolled: (ins.rows?.length ?? 0) > 0 };
}

export interface DuesCollectionResult {
  schemeId: number;
  memberCount: number;
  totalKobo: number;
  transactionRef: string | null;
}

/**
 * One-collection dues cycle: computes count(active members) × per-member
 * premium and emits a `group.dues_due` outbox event for the billing rail,
 * with the collection period stamped on the scheme row. Idempotent per
 * (scheme, period): a replayed cron sees the stamped period and does not
 * double-bill the association.
 */
export async function collectSchemeDues(
  db: SchemeDb,
  schemeId: number,
  period: string, // e.g. '2026-12'
  now: Date = new Date(),
): Promise<DuesCollectionResult> {
  const scheme = await db.execute(sql`
    SELECT premium_per_member_kobo FROM association_schemes WHERE id = ${schemeId} AND status = 'active' LIMIT 1
  `);
  const perMember = BigInt(String((scheme.rows[0] as Record<string, unknown> | undefined)?.premium_per_member_kobo ?? "0"));
  if (perMember <= 0n) throw new Error(`Scheme ${schemeId} not found or inactive`);
  const members = await db.execute(sql`
    SELECT count(*)::int AS n FROM association_scheme_members WHERE scheme_id = ${schemeId} AND status = 'active'
  `);
  const memberCount = Number((members.rows[0] as Record<string, unknown>).n ?? 0);
  const totalKobo = perMember * BigInt(memberCount);
  if (memberCount === 0) return { schemeId, memberCount, totalKobo: 0, transactionRef: null };

  const ref = `DUES-${schemeId}-${period}`;
  const claim = await db.execute(sql`
    UPDATE association_schemes
       SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ lastDuesPeriod: period })}::jsonb,
           updated_at = ${now}
     WHERE id = ${schemeId}
       AND (metadata->>'lastDuesPeriod') IS DISTINCT FROM ${period}
  `);
  if ((claim.rowCount ?? 0) === 0) {
    return { schemeId, memberCount, totalKobo: 0, transactionRef: null }; // replayed period
  }
  await db.execute(sql`
    INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
    VALUES ('group_scheme', ${String(schemeId)}, 'group.dues_due', 'group.dues_due',
            ${JSON.stringify({ schemeId, period, memberCount, totalKobo: totalKobo.toString(), ref })},
            'pending', ${now})
  `);
  return { schemeId, memberCount, totalKobo: Number(totalKobo), transactionRef: ref };
}
