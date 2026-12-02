/**
 * publicDashboard.test.ts — §07 Public Claims Dashboard Tests (2026-12-02 W14)
 *
 * Covers D1–D6 math, two-runs-behind boundary, sample-size flag at 99/100.
 * Real PGlite DB. createCaller UNPREFIXED.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

process.env.PERMIFY_FAIL_OPEN = "true";
let pgliteChild: ChildProcess | null = null;
let testRunId = 0;

async function probeFreePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

async function startPglite(): Promise<void> {
  const port = await probeFreePort();
  const script = path.resolve(__dirname, "../../tests/integration/setup/pgliteServer.mjs");
  pgliteChild = spawn(process.execPath, [script], { env: { ...process.env, PGLITE_PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("PGlite start timeout")), 30_000);
    pgliteChild!.stdout!.on("data", d => { if (String(d).includes("PGLITE_READY")) { clearTimeout(to); resolve(); } });
    pgliteChild!.on("exit", c => reject(new Error(`pglite exited ${c}`)));
  });
  process.env.POSTGRES_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
}

async function createTablesAndSeed() {
  const { getDb } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");
  await db.execute(sql`DROP TABLE IF EXISTS claims CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS claims_payments CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS dashboard_metrics CASCADE`);
  await db.execute(sql`CREATE TABLE claims (id SERIAL PRIMARY KEY, "claimNumber" VARCHAR(64) NOT NULL UNIQUE, "policyId" INTEGER NOT NULL, "claimantId" INTEGER NOT NULL, "assignedAdjusterId" INTEGER, status VARCHAR(32) NOT NULL DEFAULT 'submitted', "claimType" VARCHAR(64) NOT NULL, "incidentDate" TIMESTAMP NOT NULL, "reportedDate" TIMESTAMP NOT NULL DEFAULT NOW(), "claimedAmount" NUMERIC(18,2) NOT NULL, "approvedAmount" NUMERIC(18,2), "paidAmount" NUMERIC(18,2), deductible NUMERIC(18,2), "incidentDescription" TEXT NOT NULL, "investigationNotes" TEXT, "rejectionReason" TEXT, "settlementDate" TIMESTAMP, "isFraudSuspected" BOOLEAN DEFAULT FALSE, "fraudScore" NUMERIC(5,4), documents JSON, metadata JSON, "tenantId" INTEGER, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`CREATE TABLE claims_payments (id SERIAL PRIMARY KEY, "claimId" INTEGER NOT NULL, "paymentRef" VARCHAR(128) NOT NULL, amount NUMERIC(15,2) NOT NULL, currency VARCHAR(8) DEFAULT 'NGN', status VARCHAR(32) DEFAULT 'completed', "createdAt" TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`CREATE TABLE dashboard_metrics (id SERIAL PRIMARY KEY, week_ending DATE NOT NULL UNIQUE, methodology_version VARCHAR(16) NOT NULL, d1_claims_received INTEGER NOT NULL, d2_claims_paid_count INTEGER NOT NULL, d3_claims_paid_value_kobo BIGINT NOT NULL, d4_median_days_to_payment NUMERIC(6,2) NOT NULL, d5_pct_inside_promise NUMERIC(5,2), d6_open_claims_over_30d INTEGER NOT NULL, sample_size_flag BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMP NOT NULL DEFAULT NOW(), refreshed_at TIMESTAMP NOT NULL DEFAULT NOW())`);
  return db;
}

async function seedClaimsForWeek(db: any, weekEnding: Date, claimCount: number, paidCount: number, opts: { openOver30?: number; fastPaymentCount?: number } = {}) {
  const { sql } = await import("drizzle-orm");
  const weekStart = new Date(weekEnding); weekStart.setDate(weekStart.getDate() - 6);
  const runId = ++testRunId;
  for (let i = 0; i < claimCount; i++) {
    const reported = new Date(weekStart.getTime() + i * 3600_000);
    const isPaid = i < paidCount;
    const settlement = isPaid ? new Date(reported.getTime() + (i < (opts.fastPaymentCount ?? paidCount) ? 24 * 3600_000 : 72 * 3600_000)) : null;
    const clmNum = `CLM-${runId}-${i}-${weekEnding.toISOString().slice(0,10)}`;
    await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "claimedAmount", "settlementDate", "incidentDescription") VALUES (${clmNum}, 1, 1, ${isPaid ? "paid" : "submitted"}, 'motor', NOW(), ${reported}, 100000, ${settlement}, 'Test')`);
    if (isPaid) {
      const claimIdResult = await db.execute(sql`SELECT id FROM claims WHERE "claimNumber" = ${clmNum}`);
      const claimId = claimIdResult.rows[0]?.id;
      if (claimId) await db.execute(sql`INSERT INTO claims_payments ("claimId", "paymentRef", amount, status) VALUES (${claimId}, ${`PAY-${runId}-${i}`}, 95000, 'completed')`);
    }
  }
  for (let i = 0; i < (opts.openOver30 ?? 0); i++) {
    const oldReported = new Date(weekEnding); oldReported.setDate(oldReported.getDate() - 45);
    await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "claimedAmount", "incidentDescription") VALUES (${`CLM-OLD-${runId}-${i}-${weekEnding.toISOString().slice(0,10)}`}, 1, 1, 'submitted', 'motor', NOW(), ${oldReported}, 100000, 'Test')`);
  }
}

describe("Public Claims Dashboard", () => {
  beforeAll(async () => { await startPglite(); }, 60_000);
  afterAll(() => { if (pgliteChild) { pgliteChild.kill("SIGTERM"); pgliteChild = null; } });

  it("computes D1–D6 correctly for a week with 100+ claims", async () => {
    const db = await createTablesAndSeed();
    const { getLatestPublishableWeekEnding, computeDashboardMetricsForWeek } = await import("../../server/lib/dashboardMetrics");
    const weekEnding = getLatestPublishableWeekEnding();
    await seedClaimsForWeek(db, weekEnding, 120, 80, { openOver30: 5, fastPaymentCount: 60 });
    const result = await computeDashboardMetricsForWeek(db, weekEnding);
    expect(result).not.toBeNull();
    expect(result!.d1ClaimsReceived).toBe(120);
    expect(result!.d2ClaimsPaidCount).toBe(80);
    expect(result!.d3ClaimsPaidValueKobo).toBe(80 * 95000 * 100);
    expect(result!.sampleSizeFlag).toBe(false);
    expect(result!.d5PctInsidePromise).not.toBeNull();
    expect(result!.d6OpenClaimsOver30d).toBe(5);
  });

  it("sets sample-size flag at 99 claims and suppresses percentages", async () => {
    const db = await createTablesAndSeed();
    const { getLatestPublishableWeekEnding, computeDashboardMetricsForWeek } = await import("../../server/lib/dashboardMetrics");
    const weekEnding = getLatestPublishableWeekEnding();
    await seedClaimsForWeek(db, weekEnding, 99, 50);
    const result = await computeDashboardMetricsForWeek(db, weekEnding);
    expect(result!.d1ClaimsReceived).toBe(99);
    expect(result!.sampleSizeFlag).toBe(true);
    expect(result!.d5PctInsidePromise).toBeNull();
  });

  it("does NOT set sample-size flag at exactly 100 claims", async () => {
    const db = await createTablesAndSeed();
    const { getLatestPublishableWeekEnding, computeDashboardMetricsForWeek } = await import("../../server/lib/dashboardMetrics");
    const weekEnding = getLatestPublishableWeekEnding();
    await seedClaimsForWeek(db, weekEnding, 100, 60);
    const result = await computeDashboardMetricsForWeek(db, weekEnding);
    expect(result!.sampleSizeFlag).toBe(false);
    expect(result!.d5PctInsidePromise).not.toBeNull();
  });

  it("D5 excludes 71-hour settlements and includes 47-hour settlements", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { getLatestPublishableWeekEnding, computeDashboardMetricsForWeek } = await import("../../server/lib/dashboardMetrics");
    const weekEnding = getLatestPublishableWeekEnding();
    const weekStart = new Date(weekEnding); weekStart.setDate(weekStart.getDate() - 6);
    const runId = ++testRunId;
    // Seed 100+ claims in the week so sampleSizeFlag is false, then 4 paid
    // with precise hour deltas: 2 at 47h (inside promise), 2 at 71h (outside).
    // Use 30-minute spacing so all settlements stay inside the 7-day week.
    for (let i = 0; i < 100; i++) {
      const reported = new Date(weekStart.getTime() + i * 30 * 60_000);
      const isPaid = i >= 96; // last 4 are paid
      const hours = i === 96 || i === 97 ? 47 : i === 98 || i === 99 ? 71 : 0;
      const settled = isPaid ? new Date(reported.getTime() + hours * 3600_000) : null;
      const clmNum = `CLM-D5-${runId}-${i}`;
      await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "claimedAmount", "settlementDate", "incidentDescription") VALUES (${clmNum}, 1, 1, ${isPaid ? "paid" : "submitted"}, 'motor', NOW(), ${reported}, 100000, ${settled}, 'Test')`);
      if (isPaid) {
        const claimIdResult = await db.execute(sql`SELECT id FROM claims WHERE "claimNumber" = ${clmNum}`);
        const claimId = claimIdResult.rows[0]?.id;
        if (claimId) await db.execute(sql`INSERT INTO claims_payments ("claimId", "paymentRef", amount, status) VALUES (${claimId}, ${`PAY-${runId}-${i}`}, 95000, 'completed')`);
      }
    }
    const result = await computeDashboardMetricsForWeek(db, weekEnding);
    expect(result!.d1ClaimsReceived).toBe(100);
    expect(result!.sampleSizeFlag).toBe(false);
    expect(result!.d2ClaimsPaidCount).toBe(4);
    // D5: only 2 of 4 are inside the 48h promise (47h ≤ 48h, 71h > 48h)
    expect(result!.d5PctInsidePromise).toBe(50);
  });

  it("two-runs-behind returns a week ending 7+ days ago", async () => {
    const { getLatestPublishableWeekEnding } = await import("../../server/lib/dashboardMetrics");
    const now = new Date("2026-12-15T12:00:00Z");
    const weekEnding = getLatestPublishableWeekEnding(now);
    const diffDays = (now.getTime() - weekEnding.getTime()) / 86_400_000;
    expect(diffDays).toBeGreaterThanOrEqual(7);
    expect(weekEnding.getDay()).toBe(0);
  });

  it("publicDashboard.getLatest returns materialized snapshot", async () => {
    const db = await createTablesAndSeed();
    const { publicDashboardRouter } = await import("../../server/routers/publicDashboard");
    const { getLatestPublishableWeekEnding, materializeDashboardMetrics } = await import("../../server/lib/dashboardMetrics");
    const weekEnding = getLatestPublishableWeekEnding();
    await seedClaimsForWeek(db, weekEnding, 110, 70, { openOver30: 3 });
    await materializeDashboardMetrics(db, weekEnding);
    const caller = publicDashboardRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: null } as any);
    const result = await caller.getLatest();
    expect(result.publishable).toBe(true);
    expect(result.metrics).not.toBeNull();
    expect(result.metrics!.d1ClaimsReceived).toBe(110);
    expect(result.metrics!.sampleSizeFlag).toBe(false);
    expect(result.methodologyVersion).toBeDefined();
  });
});
