/**
 * declinature.test.ts — §12 Declinature Taxonomy Tests (2026-12-02 W14)
 *
 * Covers D7 denominator correctness, E-share co-presence, two-person coding
 * gate at exactly ₦100,000, uncoded bucket.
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
  // Full claims schema matching drizzle/schema.ts (required because router imports the full schema)
  // 2026-12-02 W15-fix: claims DDL mirror gains "dedupKey" (drizzle/schema.ts:4983;
  // W15 idempotent FNOL). Mirrors must track the real schema.
  await db.execute(sql`DROP TABLE IF EXISTS claims CASCADE`);
  await db.execute(sql`CREATE TABLE claims (id SERIAL PRIMARY KEY, "claimNumber" VARCHAR(64) NOT NULL UNIQUE, "policyId" INTEGER NOT NULL, "claimantId" INTEGER NOT NULL, "assignedAdjusterId" INTEGER, status VARCHAR(32) NOT NULL DEFAULT 'submitted', "claimType" VARCHAR(64) NOT NULL, "incidentDate" TIMESTAMP NOT NULL, "reportedDate" TIMESTAMP NOT NULL DEFAULT NOW(), "claimedAmount" NUMERIC(18,2) NOT NULL, "approvedAmount" NUMERIC(18,2), "paidAmount" NUMERIC(18,2), deductible NUMERIC(18,2), "incidentDescription" TEXT NOT NULL, "investigationNotes" TEXT, "rejectionReason" TEXT, "settlementDate" TIMESTAMP, "isFraudSuspected" BOOLEAN DEFAULT FALSE, "fraudScore" NUMERIC(5,4), documents JSON, metadata JSON, "dedupKey" VARCHAR(64), "tenantId" INTEGER, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS declinature_codes (id SERIAL PRIMARY KEY, code VARCHAR(8) NOT NULL UNIQUE, family VARCHAR(1) NOT NULL, description TEXT NOT NULL, enters_d7_denominator BOOLEAN NOT NULL, customer_right_of_appeal BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`DROP TABLE IF EXISTS claim_declines CASCADE`);
  await db.execute(sql`CREATE TABLE claim_declines (id SERIAL PRIMARY KEY, claim_id INTEGER NOT NULL UNIQUE, primary_code VARCHAR(8) NOT NULL, secondary_code_1 VARCHAR(8), secondary_code_2 VARCHAR(8), coded_by INTEGER NOT NULL, second_coder INTEGER, amount_kobo BIGINT NOT NULL, customer_visible_at TIMESTAMP, created_at TIMESTAMP NOT NULL DEFAULT NOW())`);
  await db.execute(sql`INSERT INTO declinature_codes (code, family, description, enters_d7_denominator) VALUES ('C','C','Coverage',true),('D','D','Documentation',true),('E','E','Process',false),('F','F','Fraud',true),('L','L','Legal',true),('U','U','Uncoded',false) ON CONFLICT (code) DO NOTHING`);
  return db;
}

describe("Declinature Taxonomy", () => {
  beforeAll(async () => { await startPglite(); }, 60_000);
  afterAll(() => { if (pgliteChild) { pgliteChild.kill("SIGTERM"); pgliteChild = null; } });

  it("D7 denominator includes C, D, F, L and excludes E", async () => {
    const { entersD7, D7_DENOMINATOR_FAMILIES } = await import("../../server/lib/declinatureCodes");
    expect(entersD7("C")).toBe(true); expect(entersD7("D")).toBe(true); expect(entersD7("F")).toBe(true); expect(entersD7("L")).toBe(true);
    expect(entersD7("E")).toBe(false); expect(entersD7("U")).toBe(false);
    expect(D7_DENOMINATOR_FAMILIES).toEqual(["C","D","F","L"]);
  });

  it("two-person coding gate is strict > ₦100,000 (exactly threshold is single-coder)", async () => {
    const { requiresSecondCoder, TWO_PERSON_THRESHOLD_KOBO } = await import("../../server/lib/declinatureCodes");
    expect(TWO_PERSON_THRESHOLD_KOBO).toBe(10_000_000);
    expect(requiresSecondCoder(9_999_999)).toBe(false);
    // 2026-12-02 W14: spec §12 says ABOVE ₦100,000 — strictly greater than.
    // Exactly ₦100,000.00 (10,000,000 kobo) is handled by a single coder.
    expect(requiresSecondCoder(10_000_000)).toBe(false);
    expect(requiresSecondCoder(10_000_001)).toBe(true);
  });

  it("codeDecline stores decline and applies two-person rule", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { declinatureRouter } = await import("../../server/routers/declinature");
    const runId = ++testRunId;
    // Seed 3 rejected claims for boundary testing
    for (let i = 0; i < 3; i++) {
      await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "incidentDescription", "claimedAmount") VALUES (${`CLM-DCL-${runId}-${i}`}, 1, 1, 'rejected', 'motor', NOW(), NOW(), 'Test incident', 100000)`);
    }
    const claimRows = await db.execute(sql`SELECT id FROM claims WHERE "claimNumber" LIKE ${`CLM-DCL-${runId}-%`} ORDER BY id`);
    const claimId1 = claimRows.rows[0].id;
    const claimId2 = claimRows.rows[1].id;
    const claimId3 = claimRows.rows[2].id;
    const caller = declinatureRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 42, email: "coder@w14.test", name: "Coder", role: "staff" } } as any);
    // Below threshold — no second coder needed
    const lowResult = await caller.codeDecline({ claimId: claimId1, primaryCode: "D", amountNaira: "50000.00" });
    expect(lowResult.customerVisible).toBe(true);
    expect(lowResult.twoPersonRuleApplied).toBe(false);
    // 2026-12-02 W14: exactly ₦100,000.00 → single coder allowed (strict > gate)
    const exactResult = await caller.codeDecline({ claimId: claimId2, primaryCode: "D", amountNaira: "100000.00" });
    expect(exactResult.twoPersonRuleApplied).toBe(false);
    // ₦100,000.01 → second coder required
    await expect(caller.codeDecline({ claimId: claimId3, primaryCode: "F", amountNaira: "100000.01" })).rejects.toThrow("second coder");
    await expect(caller.codeDecline({ claimId: claimId3 + 99999, primaryCode: "F", amountNaira: "100000.00" })).rejects.toThrow("Claim not found");
  });

  it("monthly reconciliation exposes uncoded bucket when non-zero", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { declinatureRouter } = await import("../../server/routers/declinature");
    const runId = ++testRunId;
    for (let i = 0; i < 5; i++) await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "incidentDescription", "claimedAmount") VALUES (${`CLM-REC-${runId}-${i}`}, 1, 1, 'rejected', 'motor', NOW(), '2026-11-15', 'Test', 100000)`);
    const claimRows = await db.execute(sql`SELECT id FROM claims WHERE "claimNumber" LIKE ${`CLM-REC-${runId}-%`} ORDER BY id`);
    for (let i = 0; i < 3; i++) await db.execute(sql`INSERT INTO claim_declines (claim_id, primary_code, coded_by, amount_kobo, customer_visible_at) VALUES (${claimRows.rows[i].id}, 'C', 1, 5000000, NOW())`);
    const caller = declinatureRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 1, email: "admin@w14.test", name: "Admin", role: "admin" } } as any);
    const rec = await caller.getReconciliation({ yearMonth: "2026-11" });
    expect(rec.totalDecisions).toBe(5); expect(rec.codedTotal).toBe(3); expect(rec.uncodedCount).toBe(2);
    expect(rec.uncodedBucketPublished).toBe(true); expect(rec.controlFailure).toBe(true);
  });

  it("getMetrics returns D7 and E-share together", async () => {
    const db = await createTablesAndSeed();
    const { sql } = await import("drizzle-orm");
    const { declinatureRouter } = await import("../../server/routers/declinature");
    const runId = ++testRunId;
    for (let i = 0; i < 4; i++) await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "settlementDate", "incidentDescription", "claimedAmount") VALUES (${`CLM-PD-${runId}-${i}`}, 1, 1, 'paid', 'motor', NOW(), '2026-11-10', '2026-11-12', 'Test', 100000)`);
    const dCodes = ["D","D","E"];
    for (let i = 0; i < 3; i++) {
      await db.execute(sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "incidentDescription", "claimedAmount") VALUES (${`CLM-D7-${runId}-${i}`}, 1, 1, 'rejected', 'motor', NOW(), '2026-11-10', 'Test', 100000)`);
      const row = await db.execute(sql`SELECT id FROM claims WHERE "claimNumber" = ${`CLM-D7-${runId}-${i}`}`);
      await db.execute(sql`INSERT INTO claim_declines (claim_id, primary_code, coded_by, amount_kobo, customer_visible_at) VALUES (${row.rows[0].id}, ${dCodes[i]}, 1, 1000000, NOW())`);
    }
    const caller = declinatureRouter.createCaller({ req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: {}, user: { id: 1, email: "admin@w14.test", name: "Admin", role: "admin" } } as any);
    const metrics = await caller.getMetrics({ yearMonth: "2026-11" });
    expect(metrics.paidCount).toBe(4); expect(metrics.d7DenominatorDeclines).toBe(2); expect(metrics.eShareCount).toBe(1);
    expect(metrics.d7ValidClaimsPaidRate).toBeCloseTo(66.67, 1);
    expect(metrics.eSharePercentage).toBeCloseTo(14.29, 1);
    expect(metrics.gamingTest).toBeDefined();
  });
});
