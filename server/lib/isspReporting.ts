/**
 * isspReporting.ts — 2026-12-04 (W35, Trust Dividend move 05 + Premiere
 * move 6): NAICOM ISSP reporting pack. "A venture that generates the
 * Commission's ISSP statistics is a venture the Commission protects."
 *
 * Computes the Commission's own target metrics from the ledger — women
 * share of policyholders, youth (18–35) share, MSME-covered share, states
 * covered, and financial-literacy sessions delivered. Metrics with no
 * honest data source return null (never an invented number).
 */
import { sql } from "drizzle-orm";

import type { getDb } from "../db";

type IsspDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface IsspMetrics {
  computedAt: string;
  totalPolicyholders: number;
  womenSharePct: number | null;
  youthSharePct: number | null; // ages 18–35
  msmeCoveredCount: number | null;
  statesCovered: number | null;
  financialLiteracySessions: number | null; // no source yet → null
}

export async function computeIsspMetrics(db: IsspDb, now: Date = new Date()): Promise<IsspMetrics> {
  const totalRow = await db.execute(sql`
    SELECT count(DISTINCT "customerId")::int AS n FROM policies WHERE status IN ('active','bound')
  `);
  const totalPolicyholders = Number((totalRow.rows[0] as Record<string, unknown> | undefined)?.n ?? 0);

  // customers.gender is varchar ('female'/'male'/null) — honest null when
  // fewer than 20 classified rows (a ratio on 3 classified rows is noise).
  const genderRow = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE lower(c.gender) = 'female')::int AS women,
      count(*) FILTER (WHERE c.gender IS NOT NULL AND c.gender <> '')::int AS classified
    FROM customers c
    JOIN policies p ON p."customerId" = c.id
    WHERE p.status IN ('active','bound')
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  const g = (genderRow as { rows: Record<string, unknown>[] }).rows[0];
  const classified = Number(g?.classified ?? 0);
  const womenSharePct = classified >= 20 ? Math.round((Number(g?.women ?? 0) / classified) * 1000) / 10 : null;

  // customers.dateOfBirth — youth = 18..35 at computation date.
  const youthRow = await db.execute(sql`
    SELECT
      count(*) FILTER (
        WHERE c."dateOfBirth" IS NOT NULL
          AND date_part('year', age(${now.toISOString().slice(0, 10)}::date, c."dateOfBirth"::date)) BETWEEN 18 AND 35
      )::int AS youth,
      count(*) FILTER (WHERE c."dateOfBirth" IS NOT NULL)::int AS with_dob
    FROM customers c
    JOIN policies p ON p."customerId" = c.id
    WHERE p.status IN ('active','bound')
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  const y = (youthRow as { rows: Record<string, unknown>[] }).rows[0];
  const withDob = Number(y?.with_dob ?? 0);
  const youthSharePct = withDob >= 20 ? Math.round((Number(y?.youth ?? 0) / withDob) * 1000) / 10 : null;

  // MSME cover: active group schemes' member count + business coverageType policies.
  const msmeRow = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM association_scheme_members WHERE status = 'active') AS scheme_members,
      (SELECT count(DISTINCT "customerId")::int FROM policies
        WHERE status IN ('active','bound') AND "coverageType" IN ('business','msme','micro')) AS business_policies
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  const m = (msmeRow as { rows: Record<string, unknown>[] }).rows[0];
  const msmeCoveredCount = m ? Number(m.scheme_members ?? 0) + Number(m.business_policies ?? 0) : null;

  // States covered: distinct customer state among active policyholders.
  const statesRow = await db.execute(sql`
    SELECT count(DISTINCT nullif(trim(c.state), ''))::int AS n
    FROM customers c
    JOIN policies p ON p."customerId" = c.id
    WHERE p.status IN ('active','bound')
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  const s = (statesRow as { rows: Record<string, unknown>[] }).rows[0];
  const statesCovered = s ? Number(s.n ?? 0) : null;

  return {
    computedAt: now.toISOString(),
    totalPolicyholders,
    womenSharePct,
    youthSharePct,
    msmeCoveredCount,
    statesCovered,
    financialLiteracySessions: null, // honest: no literacy-session ledger yet
  };
}
