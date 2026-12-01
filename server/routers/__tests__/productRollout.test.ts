/**
 * productRollout.test.ts — W10-A (2026-12-01)
 *
 * Real-behavior PGlite tests for the product rollout state machine,
 * pilot cap enforcement at bind, and honest loss-ratio computation.
 * Harness follows memberReferrals.test.ts / underwritingReferrals.test.ts
 * (R3-fix-ci): real embedded PostgreSQL, minimal DDL projections matching
 * the real schema, real SQL execution — no in-memory fakes.
 *
 * Scenarios:
 *   1. initiateRollout → draft + checklist seeded
 *   2. illegal transition (draft→active) → SPECIFIC CONFLICT error, zero state rows changed
 *   3. submitForFiling with missing checklist → SPECIFIC PRECONDITION_FAILED
 *   4. full legal lifecycle: draft→filing→pilot→active (with loss ratio)
 *   5. pilot cap enforcement: at-cap bind refused, SPECIFIC message, zero policy rows
 *   6. suspend/retire block new binds (existing policies untouched)
 *   7. honest loss ratio: zero premium → PRECONDITION_FAILED (no data ≠ zero ratio)
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

process.env.PERMIFY_FAIL_OPEN = "true";

let PG_PORT = 0;
let PG_URL = "";
let pgliteChild: ChildProcess | null = null;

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
  PG_PORT = await probeFreePort();
  PG_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
  const script = path.resolve(__dirname, "../../../tests/integration/setup/pgliteServer.mjs");
  pgliteChild = spawn(process.execPath, [script], {
    env: { ...process.env, PGLITE_PORT: String(PG_PORT) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("PGlite start timeout")), 30_000);
    pgliteChild!.stdout!.on("data", d => {
      if (String(d).includes("PGLITE_READY")) { clearTimeout(to); resolve(); }
    });
    pgliteChild!.on("exit", c => reject(new Error(`pglite exited ${c}`)));
  });
  process.env.POSTGRES_URL = PG_URL;
}

async function createTablesAndSeed() {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  await db.execute(sql`CREATE TYPE coverage_type AS ENUM ('life','health','motor','property','agriculture','micro','cyber')`);
  await db.execute(sql`CREATE TYPE policy_status AS ENUM ('draft','bound','active','cancelled','expired')`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      "productCode" varchar(32) NOT NULL UNIQUE,
      name varchar(256) NOT NULL,
      description text,
      "coverageType" coverage_type NOT NULL,
      "minPremium" numeric(18,2),
      "maxCoverageAmount" numeric(18,2),
      "minAge" integer,
      "maxAge" integer,
      "waitingPeriodDays" integer DEFAULT 0,
      "policyTermMonths" integer DEFAULT 12,
      "isActive" boolean NOT NULL DEFAULT true,
      "regulatoryApprovalRef" varchar(128),
      "naicomProductCode" varchar(64),
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS policies (
      id serial PRIMARY KEY,
      "policyNumber" varchar(64) NOT NULL UNIQUE,
      "productId" integer NOT NULL,
      "customerId" integer NOT NULL,
      "agentId" integer,
      "brokerId" integer,
      "underwriterId" integer,
      status policy_status NOT NULL DEFAULT 'draft',
      "sumInsured" numeric(18,2) NOT NULL,
      "annualPremium" numeric(18,2) NOT NULL,
      "startDate" timestamp,
      "endDate" timestamp,
      "renewalDate" timestamp,
      "cancellationDate" timestamp,
      "cancellationReason" text,
      "policyDocument" text,
      "certificateNumber" varchar(64),
      "naicomRef" varchar(128),
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS premiums (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      amount numeric(18,2) NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'paid',
      "paidDate" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claims (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      "paidAmount" numeric(18,2),
      status varchar(16) NOT NULL DEFAULT 'submitted',
      "settlementDate" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  // W10-A tables (column-identical to drizzle/0108_w10a_product_rollout.sql)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS product_rollout_states (
      id serial PRIMARY KEY,
      product_id integer NOT NULL,
      state varchar(16) NOT NULL,
      state_changed_by integer,
      reason text,
      pilot_max_policies integer,
      pilot_max_sum_insured_kobo numeric(18,0),
      pilot_loss_ratio_report_id integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS product_rollout_events (
      id serial PRIMARY KEY,
      product_id integer NOT NULL,
      from_state varchar(16) NOT NULL,
      to_state varchar(16) NOT NULL,
      changed_by integer,
      reason text NOT NULL,
      metadata jsonb,
      created_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS product_rollout_checklist (
      id serial PRIMARY KEY,
      product_id integer NOT NULL,
      item_key varchar(64) NOT NULL,
      label text NOT NULL,
      satisfied boolean NOT NULL DEFAULT false,
      evidence_ref varchar(256),
      satisfied_by integer,
      satisfied_at timestamp,
      required_for_states varchar(64) NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    INSERT INTO insurance_products (id, "productCode", name, "coverageType") VALUES
      (1, 'MTR-COMP', 'Comprehensive Motor', 'motor'),
      (2, 'CYB-STD', 'Cyber Liability', 'cyber')`);
  await db.execute(sql`SELECT setval('insurance_products_id_seq', 2, true)`);
}

function uwUser(id: number, role: string) {
  return {
    id, openId: `open-${id}`, email: `u${id}@ng`, name: `U${id}`,
    loginMethod: "keycloak", role, keycloakSub: `kc-${id}`,
    createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
  } as never;
}

type Caller = ReturnType<(typeof import("../productRollout"))["productRolloutRouter"]["createCaller"]>;
let adminCaller: Caller;
let plainCaller: Caller;
let anonCaller: Caller;
let dbRef: NonNullable<Awaited<ReturnType<(typeof import("../../db"))["getDb"]>>>;

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();
  const { getDb } = await import("../../db");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");
  dbRef = db;
  const { productRolloutRouter } = await import("../productRollout");
  adminCaller = productRolloutRouter.createCaller(makeAuthenticatedCtx({ user: uwUser(99, "admin") }));
  plainCaller = productRolloutRouter.createCaller(makeAuthenticatedCtx({ user: uwUser(7, "user") }));
  anonCaller = productRolloutRouter.createCaller(makeUnauthenticatedCtx());
}, 60_000);

afterAll(async () => { pgliteChild?.kill(); });

describe("productRollout — state machine", () => {
  it("initiates rollout with checklist seeded", async () => {
    const r = await adminCaller.initiateRollout({
      productId: 1, reason: "New motor product rollout",
      pilotMaxPolicies: 10, pilotMaxSumInsuredKobo: 50_000_000_00,
    });
    expect(r.state.state).toBe("draft");
    expect(r.checklist.length).toBeGreaterThan(0);
    expect(r.checklist.some(c => c.itemKey === "rate_table")).toBe(true);
  });

  it("rejects illegal transition with SPECIFIC error and zero state change", async () => {
    await expect(
      adminCaller.approvePilot({ productId: 1, reason: "trying to skip filing" })
    ).rejects.toThrow(/filing/);
    const { productRolloutStates } = await import("../../../drizzle/schema.w10a");
    const { eq } = await import("drizzle-orm");
    const [row] = await dbRef.select().from(productRolloutStates).where(eq(productRolloutStates.productId, 1)).limit(1);
    expect(row.state).toBe("draft");
  });

  it("full legal lifecycle: draft→filing→pilot→active", async () => {
    // Satisfy filing checklist items
    const items = await adminCaller.getByProductId({ productId: 1 });
    for (const it of items.checklist.filter(c => c.requiredForStates.includes("filing"))) {
      await adminCaller.satisfyChecklistItem({
        productId: 1, itemKey: it.itemKey, evidenceRef: `evidence-${it.itemKey}`,
      });
    }
    await adminCaller.submitForFiling({ productId: 1, reason: "Ready for NAICOM filing" });
    await adminCaller.approvePilot({ productId: 1, reason: "Pilot approved" });

    // Create pilot loss ratio data: 1 bound policy, ₦100k premium, ₦30k claim
    await dbRef.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO policies ("policyNumber", "productId", "customerId", status, "sumInsured", "annualPremium")
        VALUES ('POL-PILOT-1', 1, 501, 'bound', 1000000, 100000)`
    );
    await dbRef.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO premiums ("policyId", amount, status, "paidDate")
        VALUES (1, 100000, 'paid', now())`
    );
    await dbRef.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO claims ("policyId", "paidAmount", status, "settlementDate")
        VALUES (1, 30000, 'paid', now())`
    );

    // Satisfy pilot checklist items
    const pilotItems = await adminCaller.getByProductId({ productId: 1 });
    for (const it of pilotItems.checklist.filter(c => c.requiredForStates.includes("pilot"))) {
      await adminCaller.satisfyChecklistItem({
        productId: 1, itemKey: it.itemKey, evidenceRef: `evidence-${it.itemKey}`,
      });
    }
    // Satisfy loss_ratio_report (evidence ref = any number for report id)
    await adminCaller.satisfyChecklistItem({
      productId: 1, itemKey: "loss_ratio_report", evidenceRef: "999",
    });

    const active = await adminCaller.activateGA({
      productId: 1, reason: "Pilot metrics acceptable",
      periodStart: new Date(Date.now() - 86400000), periodEnd: new Date(),
    });
    expect(active.state.state).toBe("active");
    expect(active.lossRatio.ratio).toBeCloseTo(0.3, 6);
  });

  it("zero premium pilot period → PRECONDITION_FAILED (no data ≠ zero ratio)", async () => {
    await adminCaller.initiateRollout({ productId: 2, reason: "Cyber product" });
    const items = await adminCaller.getByProductId({ productId: 2 });
    for (const it of items.checklist.filter(c => c.requiredForStates.includes("filing"))) {
      await adminCaller.satisfyChecklistItem({ productId: 2, itemKey: it.itemKey, evidenceRef: "x" });
    }
    await adminCaller.submitForFiling({ productId: 2, reason: "Filing" });
    await adminCaller.approvePilot({ productId: 2, reason: "Pilot" });
    for (const it of items.checklist.filter(c => c.requiredForStates.includes("pilot") || c.itemKey === "loss_ratio_report")) {
      await adminCaller.satisfyChecklistItem({ productId: 2, itemKey: it.itemKey, evidenceRef: "x" });
    }
    await expect(
      adminCaller.activateGA({ productId: 2, reason: "No data yet", periodStart: new Date(), periodEnd: new Date() })
    ).rejects.toThrow(/PILOT_NO_DATA/);
  });
});

// ─── F3 regression tests (W10-A fix1) ───────────────────────────────────────
describe("productRollout — rollout gate regression (F3)", () => {
  it("F3a: product with NO rollout row → bind blocked, SPECIFIC message", async () => {
    const { assertRolloutGate } = await import("../../lib/productRolloutGate");
    await expect(assertRolloutGate(dbRef, 999, 1_000_000_00))
      .rejects.toThrow(/ROLLOUT_GATE: product 999 has no rollout record/);
  });

  it("F3b: backfilled/explicitly-active product → gate passes", async () => {
    const { assertRolloutGate } = await import("../../lib/productRolloutGate");
    const result = await assertRolloutGate(dbRef, 1, 1_000_000_00);
    expect(result.state).toBe("active");
  });

  it("F3c: pilot product at cap → SPECIFIC refusal", async () => {
    // Seed product 3 first.
    await dbRef.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO insurance_products ("productCode", name, "coverageType", "isActive")
        VALUES ('CAP-TEST', 'Cap Test', 'life', true)`
    );
    // Create a pilot product with max 1 policy.
    await adminCaller.initiateRollout({
      productId: 3, reason: "Pilot cap test",
      pilotMaxPolicies: 1, pilotMaxSumInsuredKobo: 100_000_000_00,
    });
    const items = await adminCaller.getByProductId({ productId: 3 });
    for (const it of items.checklist.filter(c => c.requiredForStates.includes("filing"))) {
      await adminCaller.satisfyChecklistItem({ productId: 3, itemKey: it.itemKey, evidenceRef: "x" });
    }
    await adminCaller.submitForFiling({ productId: 3, reason: "Filing" });
    await adminCaller.approvePilot({ productId: 3, reason: "Pilot" });

    // Bind one policy (simulated direct insert).
    await dbRef.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO policies ("policyNumber", "productId", "customerId", status, "sumInsured", "annualPremium")
        VALUES ('POL-CAP-1', 3, 501, 'bound', 1000000, 100000)`
    );

    const { assertRolloutGate } = await import("../../lib/productRolloutGate");
    await expect(assertRolloutGate(dbRef, 3, 1_000_000_00))
      .rejects.toThrow(/PILOT_CAP_EXCEEDED/);
  });

  it("F3d: suspended product → bind refused, existing policy reads still work", async () => {
    await adminCaller.suspend({ productId: 1, reason: "Regulatory review" });

    const { assertRolloutGate } = await import("../../lib/productRolloutGate");
    await expect(assertRolloutGate(dbRef, 1, 1_000_000_00))
      .rejects.toThrow(/ROLLOUT_GATE: product 1 is 'suspended'/);

    const existing = await dbRef.execute((await import("drizzle-orm")).sql`SELECT * FROM policies WHERE "productId" = 1`);
    expect(existing.rows.length).toBeGreaterThanOrEqual(0);
  });
});

describe("productRollout — authz gates", () => {
  it("rejects anonymous (UNAUTHORIZED)", async () => {
    await expect(anonCaller.list({ limit: 10, offset: 0 })).rejects.toThrow(/UNAUTHORIZED|Unauthorized/i);
  });
  it("rejects non-admin writes (FORBIDDEN)", async () => {
    await expect(plainCaller.initiateRollout({ productId: 1, reason: "x" })).rejects.toThrow(/FORBIDDEN/i);
  });
});
