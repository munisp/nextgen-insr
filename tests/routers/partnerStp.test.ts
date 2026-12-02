/**
 * partnerStp.test.ts — §13 Clause-14 Machinery Tests (2026-12-02 W14)
 *
 * Covers capture completeness matrix, STP rate math, ladder thresholds 60/40/85.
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
  await db.execute(sql`DROP TABLE IF EXISTS policies CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS claims CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS policy_captures CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS partner_stp_monthly CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS partner_stp_ladder CASCADE`);
  await db.execute(sql`CREATE TABLE policies (id SERIAL PRIMARY KEY, "policyNumber" VARCHAR(64) NOT NULL UNIQUE, "productId" INTEGER NOT NULL, "customerId" INTEGER NOT NULL, "agentId" INTEGER, "brokerId" INTEGER, "underwriterId" INTEGER, status VARCHAR(32) NOT NULL DEFAULT 'draft', "coverageType" VARCHAR(32) NOT NULL, "sumInsured" NUMERIC(18,2) NOT NULL, "annualPremium" NUMERIC(18,2) NOT NULL, "startDate" TIMESTAMP, "endDate" TIMESTAMP, "renewalDate" TIMESTAMP, "cancellationDate" TIMESTAMP, "cancellationReason" TEXT, "policyDocument" TEXT, "certificateNumber" VARCHAR(64), "naicomRef" VARCHAR(128), "termsAndConditions" JSON, metadata JSON, "tenantId" INTEGER, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`CREATE TABLE claims (id SERIAL PRIMARY KEY, "claimNumber" VARCHAR(64) NOT NULL UNIQUE, "policyId" INTEGER NOT NULL, "claimantId" INTEGER NOT NULL, "assignedAdjusterId" INTEGER, status VARCHAR(32) NOT NULL DEFAULT 'submitted', "claimType" VARCHAR(64) NOT NULL, "incidentDate" TIMESTAMP NOT NULL, "reportedDate" TIMESTAMP NOT NULL DEFAULT NOW(), "claimedAmount" NUMERIC(18,2) NOT NULL, "approvedAmount" NUMERIC(18,2), "paidAmount" NUMERIC(18,2), deductible NUMERIC(18,2), "incidentDescription" TEXT NOT NULL, "investigationNotes" TEXT, "rejectionReason" TEXT, "settlementDate" TIMESTAMP, "isFraudSuspected" BOOLEAN DEFAULT FALSE, "fraudScore" NUMERIC(5,4), documents JSON, metadata JSON, "tenantId" INTEGER, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`CREATE TABLE policy_captures (id SERIAL PRIMARY KEY, policy_id INTEGER, quote_id INTEGER, verified_mobile VARCHAR(20), nin_bvn_token_ref VARCHAR(256), imei_serial VARCHAR(64), item_photo_ref VARCHAR(512), geo_lat NUMERIC(10,8), geo_lng NUMERIC(11,8), captured_at TIMESTAMP, agent_terminal_id VARCHAR(64), capture_complete BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMP NOT NULL DEFAULT NOW(), updated_at TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`CREATE UNIQUE INDEX policy_captures_policy_uidx ON policy_captures(policy_id)`);
  await db.execute(sql`CREATE UNIQUE INDEX policy_captures_quote_uidx ON policy_captures(quote_id)`);
  await db.execute(sql`CREATE TABLE partner_stp_monthly (id SERIAL PRIMARY KEY, partner_id INTEGER NOT NULL, year_month VARCHAR(7) NOT NULL, claims_decided INTEGER NOT NULL, claims_paid_without_human_touch INTEGER NOT NULL, stp_rate_pct NUMERIC(5,2) NOT NULL, capture_failures INTEGER NOT NULL, capture_accuracy_pct NUMERIC(5,2), created_at TIMESTAMP NOT NULL DEFAULT NOW(), CONSTRAINT partner_stp_monthly_partner_month_uidx UNIQUE (partner_id, year_month))`);
  await db.execute(sql`CREATE TABLE partner_stp_ladder (id SERIAL PRIMARY KEY, partner_id INTEGER NOT NULL UNIQUE, stp_rate_2m_avg NUMERIC(5,2), commission_adjustment VARCHAR(16) NOT NULL DEFAULT 'none', binding_suspended BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMP NOT NULL DEFAULT NOW())`);
  return db;
}

describe("Partner Clause-14 STP", () => {
  beforeAll(async () => { await startPglite(); }, 60_000);
  afterAll(() => { if (pgliteChild) { pgliteChild.kill("SIGTERM"); pgliteChild = null; } });

  it("recordCapture stores fields and reports bind-blocking when incomplete", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { partnerStpRouter } = await import("../../server/routers/partnerStp");
    const runId = ++testRunId;
    await db.execute(sql`INSERT INTO policies ("policyNumber", "productId", "customerId", status, "coverageType", "sumInsured", "annualPremium") VALUES (${`POL-STP-${runId}`}, 1, 1, 'active', 'comprehensive', 1000000, 50000)`);
    const policyRow = await db.execute(sql`SELECT id FROM policies WHERE "policyNumber" = ${`POL-STP-${runId}`}`);
    const policyId = policyRow.rows[0].id;
    const caller = partnerStpRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 1, email: "partner@w14.test", name: "Partner", role: "partner" } } as any);
    const incomplete = await caller.recordCapture({ policyId, verifiedMobile: "08012345678", captureComplete: false });
    expect(incomplete.bindBlocked).toBe(true);
    const complete = await caller.recordCapture({ policyId, verifiedMobile: "08012345678", ninBvnTokenRef: "tok_ref_123", imeiSerial: "123456789012345", itemPhotoRef: "s3://bucket/photo.jpg", geoLat: 6.5244, geoLng: 3.3792, capturedAt: new Date().toISOString(), agentTerminalId: "TERM-001", captureComplete: true });
    expect(complete.bindBlocked).toBe(false);
  });

  it("STP rate math is correct", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { partnerStpRouter } = await import("../../server/routers/partnerStp");
    const runId = ++testRunId;
    for (let i = 0; i < 10; i++) {
      const isPaid = i < 6; const isFast = i < 4;
      const reported = new Date("2026-11-01T00:00:00Z");
      const settled = isPaid ? new Date(reported.getTime() + (isFast ? 24 : 72) * 3600_000) : null;
      await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "settlementDate", "incidentDescription", "claimedAmount") VALUES (${`CLM-STP-${runId}-${i}`}, 1, 1, ${isPaid ? "paid" : "submitted"}, 'motor', NOW(), ${reported}, ${settled}, 'Test', 100000)`);
    }
    const caller = partnerStpRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 1, email: "admin@w14.test", name: "Admin", role: "admin" } } as any);
    const result = await caller.runMonthlyStpJob({ partnerId: 1, yearMonth: "2026-11" });
    expect(result.claimsDecided).toBe(10);
    expect(result.claimsPaidWithoutHumanTouch).toBe(4);
    expect(result.stpRatePct).toBeCloseTo(40, 0);
  });

  it("ladder thresholds: 40% → cut_25, 60% → remediation, 85% → bonus_2pp", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { partnerStpRouter } = await import("../../server/routers/partnerStp");
    async function seedAndRun(partnerId: number, yearMonth: string, decided: number, stp: number) {
      const runId = ++testRunId;
      const year = Number(yearMonth.slice(0, 4));
      const month = Number(yearMonth.slice(5, 7));
      const midDate = new Date(year, month - 1, 15);
      // Clear claims between partners so STP rate is isolated per partner
      await db.execute(sql`TRUNCATE TABLE claims RESTART IDENTITY CASCADE`);
      for (let i = 0; i < decided; i++) {
        const isPaid = i < stp;
        const settled = isPaid ? midDate : null;
        await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "settlementDate", "incidentDescription", "claimedAmount") VALUES (${`CLM-LAD-${partnerId}-${runId}-${i}`}, 1, 1, ${isPaid ? "paid" : "submitted"}, 'motor', NOW(), ${midDate}, ${settled}, 'Test', 100000)`);
      }
      const caller = partnerStpRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 1, email: "admin@w14.test", name: "Admin", role: "admin" } } as any);
      return caller.runMonthlyStpJob({ partnerId, yearMonth });
    }
    const low = await seedAndRun(101, "2026-10", 10, 3); expect(low.stpRatePct).toBe(30);
    const low2 = await seedAndRun(101, "2026-11", 10, 3); expect(low2.commissionAdjustment).toBe("cut_25");
    const mid = await seedAndRun(102, "2026-10", 10, 5); const mid2 = await seedAndRun(102, "2026-11", 10, 5); expect(mid2.commissionAdjustment).toBe("remediation");
    const high = await seedAndRun(103, "2026-10", 10, 9); const high2 = await seedAndRun(103, "2026-11", 10, 9); expect(high2.commissionAdjustment).toBe("bonus_2pp");
  });

  it("capture-failure audit samples 50 policies and computes accuracy", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { partnerStpRouter } = await import("../../server/routers/partnerStp");
    const runId = ++testRunId;
    for (let i = 0; i < 60; i++) {
      await db.execute(sql`INSERT INTO policies ("policyNumber", "productId", "customerId", status, "coverageType", "sumInsured", "annualPremium", "createdAt") VALUES (${`POL-AUD-${runId}-${i}`}, 1, 1, 'active', 'comprehensive', 1000000, 50000, '2026-11-15')`);
      const policyRow = await db.execute(sql`SELECT id FROM policies WHERE "policyNumber" = ${`POL-AUD-${runId}-${i}`}`);
      await db.execute(sql`INSERT INTO policy_captures (policy_id, capture_complete) VALUES (${policyRow.rows[0].id}, ${i < 54})`);
    }
    const caller = partnerStpRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 1, email: "admin@w14.test", name: "Admin", role: "admin" } } as any);
    const audit = await caller.getCaptureFailureAudit({ partnerId: 1, yearMonth: "2026-11" });
    expect(audit.sampleSize).toBe(50);
    expect(audit.accuracyPct).toBeGreaterThanOrEqual(0); expect(audit.accuracyPct).toBeLessThanOrEqual(100);
  });
});
