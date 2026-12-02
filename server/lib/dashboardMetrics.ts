/**
 * dashboardMetrics.ts — §07 Public Claims Dashboard metric computation (2026-12-02 W14)
 *
 * Computes D1–D6 from the claims + claims_payments ledger.
 * Design choices:
 *   - Two-runs-behind: publish week ending 7 days ago so restatement is rare.
 *   - Sample-size flag: <100 claims → counts only, percentages suppressed.
 *   - Methodology version returned with every payload.
 *   - Money in exact kobo integers (nairaToKobo from moneyKobo.ts).
 *   - No PII: aggregate counts only, no claim numbers, no customer data.
 */
import { sql, eq, and, gte, lte, count, sum, avg, ne, isNull, isNotNull } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { claims } from "../../drizzle/schema";
import { claimsPayments } from "../../drizzle/schema.additions";
import { dashboardMetrics } from "../../drizzle/schema.w14";

export const METHODOLOGY_VERSION = "2026.12.02-v1";
const SAMPLE_SIZE_THRESHOLD = 100;
const PROMISE_MS = 48 * 60 * 60 * 1000;

export async function computeDashboardMetricsForWeek(
  db: NodePgDatabase<any>,
  weekEnding: Date
): Promise<{
  weekEnding: string;
  methodologyVersion: string;
  d1ClaimsReceived: number;
  d2ClaimsPaidCount: number;
  d3ClaimsPaidValueKobo: number;
  d4MedianDaysToPayment: number;
  d5PctInsidePromise: number | null;
  d6OpenClaimsOver30d: number;
  sampleSizeFlag: boolean;
} | null> {
  const weekStart = new Date(weekEnding);
  weekStart.setDate(weekStart.getDate() - 6);
  weekStart.setHours(0, 0, 0, 0);
  const weekEnd = new Date(weekEnding);
  weekEnd.setHours(23, 59, 59, 999);

  const d1Result = await db
    .select({ count: count() })
    .from(claims)
    .where(and(gte(claims.reportedDate, weekStart), lte(claims.reportedDate, weekEnd)));
  const d1ClaimsReceived = Number(d1Result[0]?.count ?? 0);

  if (d1ClaimsReceived === 0) {
    return {
      weekEnding: weekEnding.toISOString().slice(0, 10),
      methodologyVersion: METHODOLOGY_VERSION,
      d1ClaimsReceived: 0,
      d2ClaimsPaidCount: 0,
      d3ClaimsPaidValueKobo: 0,
      d4MedianDaysToPayment: 0,
      d5PctInsidePromise: null,
      d6OpenClaimsOver30d: 0,
      sampleSizeFlag: true,
    };
  }

  const paidResult = await db
    .select({ count: count(), totalValue: sum(claimsPayments.amount) })
    .from(claims)
    .innerJoin(claimsPayments, eq(claims.id, claimsPayments.claimId))
    .where(
      and(
        gte(claims.settlementDate, weekStart),
        lte(claims.settlementDate, weekEnd),
        eq(claimsPayments.status, "completed")
      )
    );
  const d2ClaimsPaidCount = Number(paidResult[0]?.count ?? 0);
  const rawPaidValue = paidResult[0]?.totalValue;
  const d3ClaimsPaidValueKobo = rawPaidValue ? Math.round(Number(rawPaidValue) * 100) : 0;

  const paidClaims = await db
    .select({ reportedDate: claims.reportedDate, settlementDate: claims.settlementDate })
    .from(claims)
    .innerJoin(claimsPayments, eq(claims.id, claimsPayments.claimId))
    .where(
      and(
        gte(claims.settlementDate, weekStart),
        lte(claims.settlementDate, weekEnd),
        eq(claimsPayments.status, "completed"),
        isNotNull(claims.reportedDate),
        isNotNull(claims.settlementDate)
      )
    );

  // 2026-12-02 W14: D4 uses calendar-day buckets (median days), but D5 must
  // use the precise millisecond delta against the 48-hour promise. A claim
  // settled at 71 hours must NOT count as inside-promise even though it
  // falls into the 2-day bucket.
  const msToPayment = paidClaims.map(c => {
    const reported = new Date(c.reportedDate).getTime();
    const settled = new Date(c.settlementDate!).getTime();
    return Math.max(0, settled - reported);
  });

  const daysToPayment = msToPayment.map(ms => Math.floor(ms / 86_400_000)).sort((a, b) => a - b);

  let d4MedianDaysToPayment = 0;
  if (daysToPayment.length > 0) {
    const mid = Math.floor(daysToPayment.length / 2);
    d4MedianDaysToPayment =
      daysToPayment.length % 2 === 1
        ? daysToPayment[mid]
        : (daysToPayment[mid - 1] + daysToPayment[mid]) / 2;
  }

  let d5PctInsidePromise: number | null = null;
  if (msToPayment.length > 0) {
    const insidePromise = msToPayment.filter(ms => ms <= PROMISE_MS).length;
    d5PctInsidePromise = Math.round((insidePromise / msToPayment.length) * 10000) / 100;
  }

  const thirtyDaysBeforeWeekEnd = new Date(weekEnd);
  thirtyDaysBeforeWeekEnd.setDate(thirtyDaysBeforeWeekEnd.getDate() - 30);

  const openResult = await db
    .select({ count: count() })
    .from(claims)
    .where(
      and(
        ne(claims.status, "paid"),
        ne(claims.status, "closed"),
        ne(claims.status, "rejected"),
        lte(claims.reportedDate, thirtyDaysBeforeWeekEnd)
      )
    );
  const d6OpenClaimsOver30d = Number(openResult[0]?.count ?? 0);

  const sampleSizeFlag = d1ClaimsReceived < SAMPLE_SIZE_THRESHOLD;

  return {
    weekEnding: weekEnding.toISOString().slice(0, 10),
    methodologyVersion: METHODOLOGY_VERSION,
    d1ClaimsReceived,
    d2ClaimsPaidCount,
    d3ClaimsPaidValueKobo,
    d4MedianDaysToPayment,
    d5PctInsidePromise: sampleSizeFlag ? null : d5PctInsidePromise,
    d6OpenClaimsOver30d,
    sampleSizeFlag,
  };
}

export async function materializeDashboardMetrics(
  db: NodePgDatabase<any>,
  weekEnding: Date
): Promise<void> {
  const computed = await computeDashboardMetricsForWeek(db, weekEnding);
  if (!computed) return;

  await db
    .insert(dashboardMetrics)
    .values({
      weekEnding: computed.weekEnding,
      methodologyVersion: computed.methodologyVersion,
      d1ClaimsReceived: computed.d1ClaimsReceived,
      d2ClaimsPaidCount: computed.d2ClaimsPaidCount,
      d3ClaimsPaidValueKobo: computed.d3ClaimsPaidValueKobo,
      d4MedianDaysToPayment: String(computed.d4MedianDaysToPayment),
      d5PctInsidePromise: computed.d5PctInsidePromise !== null ? String(computed.d5PctInsidePromise) : null,
      d6OpenClaimsOver30d: computed.d6OpenClaimsOver30d,
      sampleSizeFlag: computed.sampleSizeFlag,
      refreshedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: dashboardMetrics.weekEnding,
      set: {
        methodologyVersion: computed.methodologyVersion,
        d1ClaimsReceived: computed.d1ClaimsReceived,
        d2ClaimsPaidCount: computed.d2ClaimsPaidCount,
        d3ClaimsPaidValueKobo: computed.d3ClaimsPaidValueKobo,
        d4MedianDaysToPayment: String(computed.d4MedianDaysToPayment),
        d5PctInsidePromise: computed.d5PctInsidePromise !== null ? String(computed.d5PctInsidePromise) : null,
        d6OpenClaimsOver30d: computed.d6OpenClaimsOver30d,
        sampleSizeFlag: computed.sampleSizeFlag,
        refreshedAt: new Date(),
      },
    });
}

export function getLatestPublishableWeekEnding(now = new Date()): Date {
  const d = new Date(now);
  d.setDate(d.getDate() - 7);
  const dayOfWeek = d.getDay();
  d.setDate(d.getDate() - dayOfWeek);
  d.setHours(0, 0, 0, 0);
  return d;
}
