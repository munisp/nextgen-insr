/**
 * productOpportunityMiner.ts — 2026-12-04 (W33, §3 product intelligence).
 *
 * Mines the platform's OWN operational data for product opportunities and
 * improvement signals, and produces a ranked, evidence-linked recommendation
 * report. Signals (each computed from real tables, no mocks):
 *
 *   1. UNMET DEMAND — claim_declines concentration by primary declinature
 *      code (W14 two-person-coded). High decline volume in a family =
 *      customers wanting cover we decline = product-gap candidate.
 *   2. UW FRICTION — outbox uw.appetite_decision REFER/decline rate per
 *      product line (claim_stp_decisions + outbox topics): persistent
 *      friction = appetite/pricing adjustment candidate.
 *   3. CHURN PRESSURE — policies reaching end_date without a renewal
 *      (policies + renewal transactions), per coverage type: high lapse =
 *      retention-product candidate.
 *   4. STP READINESS — claim_stp_decisions auto-route share per product:
 *      products already auto-fulfilling well are safe expansion candidates.
 *
 * Scoring: each recommendation carries evidence (counts, rates) and a
 * simple transparent score = demand × severity weights (documented in the
 * report). The report JSON is persisted to OpenDAL
 * (learning/product_opportunities/...) and indexed in
 * product_opportunity_reports (migration 0126). OFFLINE ONLY — nothing here
 * changes pricing, appetite, or products automatically; the output is a
 * recommendation artifact for the product committee.
 */
import { sql } from "drizzle-orm";

import { productOpportunityReports } from "../../drizzle/schema.enhancements";
import type { getDb } from "../db";
import { logger } from "../_core/logger";
import { enqueueOutboxEventBestEffort } from "./outboxEmit";
import { objectStoragePut } from "./objectStorage";

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface ProductRecommendation {
  rank: number;
  kind: "new_product" | "product_improvement" | "pricing_review" | "expansion";
  title: string;
  evidence: Record<string, unknown>;
  score: number;
  rationale: string;
}

export interface ProductOpportunityReport {
  generatedAt: string;
  windowDays: number;
  signals: {
    declineConcentration: Array<{ primaryCode: string; declines: number; totalAmountKobo: number }>;
    uwFriction: Array<{ productLine: string; decisions: number; referRate: number }>;
    churnPressure: Array<{ coverageType: string; ended: number; renewed: number; lapseRate: number }>;
    stpReadiness: Array<{ productLine: string; routed: number; autoRate: number }>;
  };
  recommendations: ProductRecommendation[];
}

const MIN_EVIDENCE_COUNT = 10;

export async function runProductOpportunityMiner(
  db: GateDb,
  input: { windowDays?: number } = {},
): Promise<{ reportUri: string; recommendationCount: number; topRecommendation: string | null }> {
  const windowDays = input.windowDays ?? 90;
  const since = new Date(Date.now() - windowDays * 86_400_000);

  // ── Signal 1: decline concentration (unmet demand) ───────────────────────
  const declineRows = await db.execute(sql`
    SELECT cd.primary_code AS "primaryCode",
           COUNT(*)::int AS declines,
           COALESCE(SUM(cd.amount_kobo), 0)::bigint AS "totalAmountKobo"
      FROM claim_declines cd
     WHERE cd.created_at >= ${since}
     GROUP BY cd.primary_code
     ORDER BY declines DESC
     LIMIT 20
  `);
  const declineConcentration = (declineRows as unknown as { rows: ProductOpportunityReport["signals"]["declineConcentration"] }).rows ?? [];

  // ── Signal 2: UW friction (appetite decisions from outbox) ───────────────
  const uwRows = await db.execute(sql`
    SELECT COALESCE(o.payload ->> 'productLine', 'unknown') AS "productLine",
           COUNT(*)::int AS decisions,
           AVG(CASE WHEN o.payload ->> 'decision' IN ('refer', 'decline', 'REFER', 'DECLINE')
                    THEN 1.0 ELSE 0.0 END)::float AS "referRate"
      FROM outbox_messages o
     WHERE o.topic = 'uw.appetite_decision'
       AND o.created_at >= ${since}
     GROUP BY 1
    HAVING COUNT(*) >= ${MIN_EVIDENCE_COUNT}
     ORDER BY "referRate" DESC
     LIMIT 20
  `);
  const uwFriction = (uwRows as unknown as { rows: ProductOpportunityReport["signals"]["uwFriction"] }).rows ?? [];

  // ── Signal 3: churn pressure (ended policies without renewal) ────────────
  const churnRows = await db.execute(sql`
    SELECT p."coverageType" AS "coverageType",
           COUNT(*) FILTER (WHERE p."endDate" >= ${since} AND p."endDate" <= now())::int AS ended,
           COUNT(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM policies p2
              WHERE p2."customerId" = p."customerId"
                AND p2."coverageType" = p."coverageType"
                AND p2."startDate" >= p."endDate"
           ))::int AS renewed
      FROM policies p
     WHERE p."endDate" >= ${since} AND p."endDate" <= now()
     GROUP BY p."coverageType"
    HAVING COUNT(*) >= ${MIN_EVIDENCE_COUNT}
  `);
  const churnPressure = ((churnRows as unknown as { rows: Array<{ coverageType: string; ended: number; renewed: number }> }).rows ?? [])
    .map((r) => ({ ...r, lapseRate: r.ended > 0 ? 1 - r.renewed / r.ended : 0 }));

  // ── Signal 4: STP readiness ──────────────────────────────────────────────
  const stpRows = await db.execute(sql`
    SELECT COALESCE(csd.product_id::text, 'all') AS "productLine",
           COUNT(*)::int AS routed,
           AVG(CASE WHEN csd.route = 'auto' THEN 1.0 ELSE 0.0 END)::float AS "autoRate"
      FROM claim_stp_decisions csd
     WHERE csd.created_at >= ${since}
     GROUP BY 1
    HAVING COUNT(*) >= ${MIN_EVIDENCE_COUNT}
     ORDER BY "autoRate" DESC
     LIMIT 20
  `);
  const stpReadiness = (stpRows as unknown as { rows: ProductOpportunityReport["signals"]["stpReadiness"] }).rows ?? [];

  // ── Rank recommendations (transparent scoring) ───────────────────────────
  const recs: Omit<ProductRecommendation, "rank">[] = [];

  for (const d of declineConcentration) {
    if (d.declines < MIN_EVIDENCE_COUNT) continue;
    recs.push({
      kind: "new_product",
      title: `Review declinature family '${d.primaryCode}' — ${d.declines} coded declines in ${windowDays}d`,
      evidence: { primaryCode: d.primaryCode, declines: d.declines, totalAmountKobo: Number(d.totalAmountKobo) },
      score: d.declines * 2 + Math.min(50, Number(d.totalAmountKobo) / 1_000_000),
      rationale:
        "Sustained coded-decline volume indicates demand we systematically refuse. " +
        "Candidates: a parametric/limited-benefit variant of the declined cover, or revised appetite wording.",
    });
  }
  for (const u of uwFriction) {
    if (u.referRate < 0.4) continue;
    recs.push({
      kind: "pricing_review",
      title: `UW friction on '${u.productLine}' — ${(u.referRate * 100).toFixed(0)}% of decisions REFER/decline`,
      evidence: u as unknown as Record<string, unknown>,
      score: u.decisions * u.referRate,
      rationale:
        "High manual-referral rates mean appetite or pricing is miscalibrated for the risks actually arriving. " +
        "Candidates: re-tier appetite rules, add a rated-up acceptance band instead of referral.",
    });
  }
  for (const c of churnPressure) {
    if (c.lapseRate < 0.3) continue;
    recs.push({
      kind: "product_improvement",
      title: `Lapse rate ${(c.lapseRate * 100).toFixed(0)}% on '${c.coverageType}' — retention redesign`,
      evidence: c as unknown as Record<string, unknown>,
      score: c.ended * c.lapseRate,
      rationale:
        "A third or more of expiring policies do not renew. Candidates: loyalty pricing, auto-renewal nudges, " +
        "benefit restructuring, or a lower-tier retention product.",
    });
  }
  for (const s of stpReadiness) {
    if (s.autoRate < 0.7) continue;
    recs.push({
      kind: "expansion",
      title: `'${s.productLine}' auto-fulfills ${(s.autoRate * 100).toFixed(0)}% of claims — safe expansion candidate`,
      evidence: s as unknown as Record<string, unknown>,
      score: s.routed * s.autoRate,
      rationale:
        "Products with very high straight-through rates have proven operational control — candidates for " +
        "higher STP caps, broader distribution, or adjacent covers.",
    });
  }

  const recommendations: ProductRecommendation[] = recs
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map((r, i) => ({ ...r, rank: i + 1 }));

  const report: ProductOpportunityReport = {
    generatedAt: new Date().toISOString(),
    windowDays,
    signals: { declineConcentration, uwFriction, churnPressure, stpReadiness },
    recommendations,
  };

  // Persist artifact to OpenDAL + index row.
  const key = `learning/product_opportunities/${report.generatedAt.replace(/[:.]/g, "-")}.json`;
  const { url } = await objectStoragePut(key, JSON.stringify(report, null, 2), "application/json");
  const reportUri = url;

  await db.insert(productOpportunityReports).values({
    reportUri,
    windowDays,
    recommendationCount: recommendations.length,
    topRecommendation: recommendations[0]?.title ?? null,
  });

  await enqueueOutboxEventBestEffort(db, {
    topic: "learning.product_opportunities_mined",
    eventType: "learning.product_opportunities_mined",
    aggregateId: "product-opportunity-miner",
    aggregateType: "learning_report",
    payload: { reportUri, recommendationCount: recommendations.length, windowDays },
  });

  logger.info(`[productOpportunityMiner] report ${reportUri}: ${recommendations.length} recommendations`);
  return {
    reportUri,
    recommendationCount: recommendations.length,
    topRecommendation: recommendations[0]?.title ?? null,
  };
}
