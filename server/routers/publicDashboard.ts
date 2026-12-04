/**
 * publicDashboard.ts — §07 Public Claims Dashboard Router (2026-12-02 W14)
 *
 * PUBLIC, READ-ONLY, no auth, no PII. Returns aggregate counts only.
 * Publication rules enforced IN CODE:
 *   1. Two-runs-behind: latest week ending is 7 days ago.
 *   2. Sample-size flag: <100 claims → counts + "indicative" label, not %.
 */
import { z } from "zod";
import { eq, desc } from "drizzle-orm";

import { router, publicProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { dashboardMetrics } from "../../drizzle/schema.w14";
import { getLatestPublishableWeekEnding, METHODOLOGY_VERSION } from "../lib/dashboardMetrics";

export const publicDashboardRouter = router({
  getLatest: publicProcedure.query(async () => {
    const db = await getDb();
    if (!db) {
      return { publishable: false, reason: "Dashboard data temporarily unavailable", methodologyVersion: METHODOLOGY_VERSION, metrics: null };
    }
    const latestWeek = getLatestPublishableWeekEnding();
    const weekStr = latestWeek.toISOString().slice(0, 10);
    const rows = await db.select().from(dashboardMetrics).where(eq(dashboardMetrics.weekEnding, weekStr)).orderBy(desc(dashboardMetrics.weekEnding)).limit(1);
    const row = rows[0];
    if (!row) {
      return { publishable: false, reason: "No snapshot available for the current publication week", methodologyVersion: METHODOLOGY_VERSION, metrics: null };
    }
    return {
      publishable: true,
      weekEnding: row.weekEnding,
      methodologyVersion: row.methodologyVersion,
      metrics: {
        d1ClaimsReceived: row.d1ClaimsReceived,
        d2ClaimsPaidCount: row.d2ClaimsPaidCount,
        d3ClaimsPaidValueKobo: row.d3ClaimsPaidValueKobo,
        d4MedianDaysToPayment: Number(row.d4MedianDaysToPayment),
        d5PctInsidePromise: row.sampleSizeFlag ? null : Number(row.d5PctInsidePromise),
        d6OpenClaimsOver30d: row.d6OpenClaimsOver30d,
        sampleSizeFlag: row.sampleSizeFlag,
        indicativeLabel: row.sampleSizeFlag ? "Indicative — based on fewer than 100 claims" : null,
      },
    };
  }),

  getByWeek: publicProcedure
    .input(z.object({ weekEnding: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) {
        return { publishable: false, reason: "Dashboard data temporarily unavailable", methodologyVersion: METHODOLOGY_VERSION, metrics: null };
      }
      const rows = await db.select().from(dashboardMetrics).where(eq(dashboardMetrics.weekEnding, input.weekEnding)).limit(1);
      const row = rows[0];
      if (!row) {
        return { publishable: false, reason: "No snapshot available for the requested week", methodologyVersion: METHODOLOGY_VERSION, metrics: null };
      }
      return {
        publishable: true,
        weekEnding: row.weekEnding,
        methodologyVersion: row.methodologyVersion,
        metrics: {
          d1ClaimsReceived: row.d1ClaimsReceived,
          d2ClaimsPaidCount: row.d2ClaimsPaidCount,
          d3ClaimsPaidValueKobo: row.d3ClaimsPaidValueKobo,
          d4MedianDaysToPayment: Number(row.d4MedianDaysToPayment),
          d5PctInsidePromise: row.sampleSizeFlag ? null : Number(row.d5PctInsidePromise),
          d6OpenClaimsOver30d: row.d6OpenClaimsOver30d,
          sampleSizeFlag: row.sampleSizeFlag,
          indicativeLabel: row.sampleSizeFlag ? "Indicative — based on fewer than 100 claims" : null,
        },
      };
    }),

  getMethodology: publicProcedure.query(() => ({
    version: METHODOLOGY_VERSION,
    lastUpdated: "2026-12-02",
    definitions: [
      { metric: "D1 — Claims Received", definition: "Count of claims notified to A&G in the publication week. A claim is counted on the date it is first reported, regardless of when the loss occurred." },
      { metric: "D2 — Claims Paid (Count)", definition: "Count of claims for which payment was completed in the publication week. A claim is counted on the settlement date, not the decision date." },
      { metric: "D3 — Claims Paid (Value)", definition: "Total value of claims paid in the publication week, in Nigerian kobo (exact integer, no rounding)." },
      { metric: "D4 — Median Days to Payment", definition: "Median number of calendar days from claim notification (reportedDate) to payment completion (settlementDate) for claims paid in the publication week." },
      { metric: "D5 — % Paid Inside Promise", definition: "Percentage of claims paid in the publication week that were settled within 48 hours of notification. Our public promise is 48 hours; this metric measures whether we kept it." },
      { metric: "D6 — Open Claims Over 30 Days", definition: "Count of claims that are neither paid, closed nor rejected and have been open for more than 30 calendar days as at the week end." },
    ],
    publicationRules: [
      "Two runs behind: we publish the week ending 7 days ago, so the number is final and restatement is rare.",
      "No manual edit: every figure is generated from the ledger. Any manual intervention is logged and disclosed.",
      "Bad months are published: the dashboard's value is that it is credible when the news is bad.",
      "Sample-size flag: below 100 claims in a period, we show counts and label the rate as indicative rather than a percentage.",
      "External check: once a year, an independent reviewer samples 25 settled claims and confirms they appear in the published figures.",
    ],
  })),

  // 2026-12-04 (W35, Premiere U9): roadside certificate verification.
  // PUBLIC, no auth, NO PII — returns only what a traffic officer needs:
  // authentic + in-force, product class, expiry. A cancelled policy's QR
  // FAILS here. Verifies in well under ten seconds (one indexed lookup).
  verifyCertificate: publicProcedure
    .input(z.object({ token: z.string().min(10).max(512) }).strict())
    .query(async ({ input }) => {
      const { verifyCertificateToken } = await import("../lib/certificateQr");
      const parts = verifyCertificateToken(input.token);
      if (!parts) {
        return { authentic: false as const };
      }
      const db = await getDb();
      if (!db) {
        return { authentic: false as const };
      }
      const { sql } = await import("drizzle-orm");
      const rows = await db.execute(sql`
        SELECT p.id, p.status, p."policyNumber", p."coverageType", p."endDate"
          FROM policies p
         WHERE p.id = ${parts.policyId} AND p."policyNumber" = ${parts.policyNumber}
         LIMIT 1
      `);
      const policy = rows.rows[0] as Record<string, unknown> | undefined;
      if (!policy) return { authentic: false as const };
      const status = String(policy.status);
      const endDate = policy.endDate ? new Date(String(policy.endDate)) : null;
      const inForce = status === "active" && (!endDate || endDate >= new Date());
      return {
        authentic: true as const,
        inForce,
        status,
        coverageType: String(policy.coverageType ?? ""),
        expiryDate: endDate ? endDate.toISOString().slice(0, 10) : null,
      };
    }),

  // ── W36 (2026-12-04): public status page data ────────────────────────────
  // Real component health, honest degradation, no PII, no manual overrides.
  // Each check runs a live probe; failures are reported, never swallowed.
  publicStatus: publicProcedure.query(async () => {
    const { sql } = await import("drizzle-orm");
    type Component = { name: string; status: "operational" | "degraded" | "outage"; latencyMs: number | null };
    const components: Component[] = [];

    // Postgres — primary data store
    {
      const t0 = Date.now();
      try {
        const db = await getDb();
        if (!db) throw new Error("no pool");
        await db.execute(sql`SELECT 1`);
        components.push({ name: "postgres", status: "operational", latencyMs: Date.now() - t0 });
      } catch {
        components.push({ name: "postgres", status: "outage", latencyMs: null });
      }
    }

    // Redis — cache/queues (optional; absence is degraded, not outage)
    {
      const t0 = Date.now();
      try {
        const { getRedisClient } = await import("../lib/redisClient");
        // getRedisClient() is SYNCHRONOUS (returns the shared lazy ioredis
        // client); awaiting it trips @typescript-eslint/await-thenable.
        const r = getRedisClient();
        await r.ping();
        components.push({ name: "redis", status: "operational", latencyMs: Date.now() - t0 });
      } catch {
        components.push({ name: "redis", status: "degraded", latencyMs: null });
      }
    }

    // Outbox pipeline lag — freshest pending outbox event age as the proxy
    {
      try {
        const db = await getDb();
        if (!db) throw new Error("no pool");
        const rows = await db.execute(sql`
          SELECT EXTRACT(EPOCH FROM (now() - MIN(created_at)))::int AS lag_seconds
            FROM outbox_messages WHERE status = 'pending'
        `);
        const lag = (rows.rows[0] as Record<string, unknown> | undefined)?.lag_seconds;
        const lagSeconds = lag == null ? 0 : Number(lag);
        components.push({
          name: "event-pipeline",
          status: lagSeconds <= 300 ? "operational" : lagSeconds <= 1800 ? "degraded" : "outage",
          latencyMs: lagSeconds * 1000,
        });
      } catch {
        components.push({ name: "event-pipeline", status: "degraded", latencyMs: null });
      }
    }

    // Quote engine — rating tables reachable (the quote-to-bind path)
    {
      const t0 = Date.now();
      try {
        const db = await getDb();
        if (!db) throw new Error("no pool");
        await db.execute(sql`SELECT 1 FROM rating_tables LIMIT 1`);
        components.push({ name: "quote-engine", status: "operational", latencyMs: Date.now() - t0 });
      } catch {
        components.push({ name: "quote-engine", status: "outage", latencyMs: null });
      }
    }

    const overall: "operational" | "degraded" | "outage" = components.some(c => c.status === "outage")
      ? "outage"
      : components.some(c => c.status === "degraded")
        ? "degraded"
        : "operational";

    return {
      overall,
      checkedAt: new Date().toISOString(),
      components,
      // No uptime percentages are fabricated — only live probes. Historical
      // uptime comes from the monitoring stack, not this endpoint.
      methodology: "live probes only; no cached or manual values",
    };
  }),

  // ── W37 (2026-12-04): beachhead funnel ───────────────────────────────────
  // Trust Dividend / Premiere Position beachhead metrics, computed live from
  // the real tables. Every stage is an honest COUNT; when the DB is
  // unavailable the proc returns nulls with available:false instead of
  // zeros (zeros would fabricate an empty funnel). No PII is exposed.
  beachheadFunnel: publicProcedure.query(async () => {
    const { sql } = await import("drizzle-orm");
    const unavailable = {
      available: false as const,
      trialCoversIssued: null, trialCoversConverted: null, trialCoversExpired: null,
      trialConversionPct: null,
      usageCoverTrip: null, usageCoverDay: null, usageCoverActive: null,
      diasporaEvents: null, diasporaBoundPolicies: null,
      methodology: "live counts from trial_covers / usage_cover_activations / diaspora_remittance_events",
    };
    try {
      const db = await getDb();
      if (!db) return unavailable;
      const [t] = (await db.execute(sql`
        SELECT
          count(*)::int AS issued,
          count(*) FILTER (WHERE converted_policy_id IS NOT NULL)::int AS converted,
          count(*) FILTER (WHERE status = 'expired' OR (status <> 'converted' AND ends_at < now()))::int AS expired
        FROM trial_covers
      `)).rows as Array<{ issued: number; converted: number; expired: number }>;
      const [u] = (await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE cover_type = 'trip')::int AS trip,
          count(*) FILTER (WHERE cover_type = 'day')::int AS day,
          count(*) FILTER (WHERE status = 'active' AND expires_at > now())::int AS active
        FROM usage_cover_activations
      `)).rows as Array<{ trip: number; day: number; active: number }>;
      const [d] = (await db.execute(sql`
        SELECT
          count(*)::int AS events,
          count(*) FILTER (WHERE status IN ('bound','completed'))::int AS bound
        FROM diaspora_remittance_events
      `)).rows as Array<{ events: number; bound: number }>;
      return {
        available: true as const,
        trialCoversIssued: t.issued,
        trialCoversConverted: t.converted,
        trialCoversExpired: t.expired,
        trialConversionPct: t.issued > 0 ? Math.round((t.converted / t.issued) * 1000) / 10 : null,
        usageCoverTrip: u.trip,
        usageCoverDay: u.day,
        usageCoverActive: u.active,
        diasporaEvents: d.events,
        diasporaBoundPolicies: d.bound,
        methodology: "live counts from trial_covers / usage_cover_activations / diaspora_remittance_events",
      };
    } catch {
      return unavailable;
    }
  }),
});
