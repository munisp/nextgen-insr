/**
 * partnerConcentration.ts — 2026-12-04 (W35, Trust Dividend risk 2):
 * partner concentration cap. One payment platform or retailer representing
 * 40% of new business can reprice or disintermediate at will — the doc's
 * rule: cap any single partner at 25% of new business.
 *
 * checkPartnerConcentration is called on the embedded bind path BEFORE the
 * policy is written. Over-cap behaviour is REFER (fail-closed for that
 * bind, alert row persisted, outbox event emitted) — the partner's next
 * bind waits for human review, exactly like UW appetite breaches. The cap
 * is product-as-data: PARTNER_CONCENTRATION_CAP_PCT env (default 25).
 *
 * Window: trailing 30 days of embedded policies, attributed via
 * policies.metadata->>'partnerCode' (the embedded factory's own stamp).
 */
import { sql } from "drizzle-orm";

import { TRPCError } from "@trpc/server";
import { logger } from "../_core/logger";
import type { getDb } from "../db";

type ConcDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const PARTNER_CONCENTRATION_CAP_PCT_DEFAULT = 25;
export const CONCENTRATION_WINDOW_DAYS = 30;
/** Below this, shares are noise — a 2-policy day can't be 50% concentrated. */
export const MIN_WINDOW_POLICIES = 20;

export function concentrationCapPct(): number {
  const raw = Number(process.env.PARTNER_CONCENTRATION_CAP_PCT);
  return Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : PARTNER_CONCENTRATION_CAP_PCT_DEFAULT;
}

export interface ConcentrationCheck {
  partnerCode: string;
  windowPolicies: number;
  partnerPolicies: number;
  sharePct: number;
  capPct: number;
  overCap: boolean;
}

export async function measurePartnerShare(
  db: ConcDb,
  partnerCode: string,
  now: Date = new Date(),
): Promise<ConcentrationCheck> {
  const windowStart = new Date(now.getTime() - CONCENTRATION_WINDOW_DAYS * 86_400_000);
  const rows = await db.execute(sql`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE p.metadata->>'partnerCode' = ${partnerCode})::int AS partner
    FROM policies p
    WHERE p.metadata->>'channel' = 'embedded'
      AND p."createdAt" >= ${windowStart}
  `);
  const r = rows.rows[0] as Record<string, unknown> | undefined;
  const windowPolicies = Number(r?.total ?? 0);
  const partnerPolicies = Number(r?.partner ?? 0);
  const sharePct = windowPolicies > 0 ? (partnerPolicies / windowPolicies) * 100 : 0;
  const capPct = concentrationCapPct();
  return {
    partnerCode,
    windowPolicies,
    partnerPolicies,
    sharePct: Math.round(sharePct * 100) / 100,
    capPct,
    overCap: windowPolicies >= MIN_WINDOW_POLICIES && sharePct > capPct,
  };
}

/**
 * Bind-path gate. Throws PRECONDITION_FAILED (REFER semantics) when the
 * partner is over cap; persists an idempotent daily alert either way when
 * the cap is breached.
 */
export async function assertPartnerUnderConcentrationCap(
  db: ConcDb,
  partnerCode: string,
  now: Date = new Date(),
): Promise<ConcentrationCheck> {
  const check = await measurePartnerShare(db, partnerCode, now);
  if (!check.overCap) return check;

  const windowEnd = now.toISOString().slice(0, 10);
  const windowStart = new Date(now.getTime() - CONCENTRATION_WINDOW_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  await db.execute(sql`
    INSERT INTO partner_concentration_alerts
      (partner_code, window_start, window_end, partner_share_pct,
       partner_policies, total_policies, action)
    VALUES
      (${partnerCode}, ${windowStart}, ${windowEnd}, ${check.sharePct},
       ${check.partnerPolicies}, ${check.windowPolicies}, 'referred')
    ON CONFLICT (partner_code, window_end) DO NOTHING
  `);
  logger.warn(
    { partnerCode, sharePct: check.sharePct, capPct: check.capPct },
    "[PartnerConcentration] cap breached — bind REFERRED",
  );
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message:
      `Partner ${partnerCode} is at ${check.sharePct}% of new embedded business ` +
      `(cap ${check.capPct}%, trailing ${CONCENTRATION_WINDOW_DAYS}d). Bind referred for review — ` +
      `concentration risk policy (Trust Dividend: cap any single partner at 25%).`,
  });
}
