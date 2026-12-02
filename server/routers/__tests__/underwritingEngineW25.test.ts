/**
 * underwritingEngineW25.test.ts — W25 (2026-12-04) underwriting engine completion.
 *
 * Real-behavior PGlite tests for:
 *   1. Tiered auto-bind authority in bindPolicy (agent ≤ ₦250k, senior ≤ ₦2m,
 *      CUO no limit) — denied above authority with audit row.
 *   2. Pricing governance: bind blocked when premium deviates from rating-engine
 *      output without a pricing override sign-off.
 *   3. 6-stage rating persistence: quote_rating_stages rows per quote.
 *   4. Appetite-as-data: uw_appetite_rules drive accept/refer/decline in
 *      runUnderwritingCheck; unknown class = REFER (fail-closed).
 *
 * Harness follows underwritingFailClosedW1S.test.ts (W1-S): real embedded PGlite,
 * minimal table projections, fake Ollama HTTP server (no function mocks on the
 * production path).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.PERMIFY_FAIL_OPEN = "true";

let PG_PORT = 0;
let PG_URL = "";
let pgliteChild: ChildProcess | null = null;
let ollamaServer: Server | null = null;

// Sum-insured values the fake Ollama keys its behavior on.
const SUM_VALID = 5_000_000; // → valid JSON score
const SUM_GARBAGE = 1_000_000; // → unparseable response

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
    pgliteChild!.stdout!.on("data", (d) => {
      if (String(d).includes("PGLITE_READY")) {
        clearTimeout(to);
        resolve();
      }
    });
    pgliteChild!.on("exit", (c) => reject(new Error(`pglite exited ${c}`)));
  });
  process.env.POSTGRES_URL = PG_URL;
}

async function startFakeOllama(): Promise<void> {
  const port = await probeFreePort();
  ollamaServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const ok = body.includes(SUM_VALID.toLocaleString());
      res.setHeader("content-type", "application/json");
      if (ok) {
        res.end(JSON.stringify({ response: '{"score":30,"category":"low","conditions":[]}' }));
      } else {
        // Unparseable for SUM_GARBAGE
        res.end(JSON.stringify({ response: "GARBAGE_NOT_JSON" }));
      }
    });
  });
  await new Promise<void>((resolve) => ollamaServer!.listen(port, "127.0.0.1", resolve));
  process.env.OLLAMA_URL = `http://127.0.0.1:${port}/api/generate`;
}

async function db() {
  const { getDb } = await import("../../db");
  const d = await getDb();
  if (!d) throw new Error("PGlite DB not reachable");
  return d;
}

async function createTablesAndSeed() {
  const { sql } = await import("drizzle-orm");
  const d = await db();

  await d.execute(sql`
    CREATE TYPE coverage_type AS ENUM
      ('life', 'health', 'motor', 'property', 'liability', 'marine',
       'aviation', 'agriculture', 'credit', 'travel', 'micro', 'group_life',
       'annuity', 'pension')`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      "productCode" varchar(32) NOT NULL UNIQUE,
      name varchar(256) NOT NULL,
      "coverageType" coverage_type NOT NULL,
      "isActive" boolean NOT NULL DEFAULT true,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS policies (
      id serial PRIMARY KEY,
      "policyNumber" varchar(64) NOT NULL UNIQUE,
      "productId" integer NOT NULL,
      "customerId" integer NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'draft',
      "coverageType" coverage_type NOT NULL,
      "sumInsured" numeric(18,2) NOT NULL,
      "annualPremium" numeric(18,2) NOT NULL,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS customers (
      id serial PRIMARY KEY,
      status varchar(32) NOT NULL DEFAULT 'active',
      "keycloakSub" text
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS claims (
      id serial PRIMARY KEY,
      "claimantId" integer NOT NULL,
      status varchar(32) NOT NULL DEFAULT 'submitted'
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS rating_tables (
      id serial PRIMARY KEY,
      "productCode" text,
      "coverageClass" text,
      "effectiveFrom" timestamp NOT NULL,
      "effectiveTo" timestamp,
      status varchar(16) NOT NULL DEFAULT 'draft',
      version integer NOT NULL,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);
  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS rating_factors (
      id serial PRIMARY KEY,
      "tableId" integer NOT NULL,
      "factorType" varchar(32) NOT NULL,
      "factorKey" text NOT NULL,
      value numeric(18,6) NOT NULL,
      "minClamp" numeric(18,6),
      "maxClamp" numeric(18,6),
      "sortOrder" integer NOT NULL,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS policy_quotes (
      id serial PRIMARY KEY,
      "customerId" integer,
      "agentId" integer,
      "productId" integer,
      "productName" text,
      "productType" varchar(64),
      "sumInsured" numeric(18,2),
      "premiumAmount" numeric(18,2),
      "stampDuty" numeric(18,2),
      "totalPayable" numeric(18,2),
      "durationMonths" integer,
      "coverageType" varchar(64),
      status varchar(32) NOT NULL DEFAULT 'pending',
      "validUntil" timestamp,
      metadata jsonb,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS underwriting_applications (
      id serial PRIMARY KEY,
      "applicationRef" varchar(128) NOT NULL UNIQUE,
      "customerId" integer,
      "agentId" integer,
      "productId" integer NOT NULL,
      status varchar(32) NOT NULL DEFAULT 'pending',
      "riskScore" numeric(5,2),
      "riskCategory" varchar(32),
      "sumInsured" numeric(15,2),
      "proposedPremium" numeric(15,2),
      "finalPremium" numeric(15,2),
      "loadingPct" numeric(5,2) DEFAULT '0',
      exclusions jsonb,
      conditions jsonb,
      "underwriterNotes" text,
      "underwriterId" integer,
      "reviewedAt" timestamp,
      "decisionAt" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS quote_rating_stages (
      id serial PRIMARY KEY,
      "quote_id" integer NOT NULL,
      "stage_number" integer NOT NULL,
      "stage_name" varchar(32) NOT NULL,
      "input_json" jsonb NOT NULL,
      "output_amount" numeric(18,2) NOT NULL,
      "computed_at" timestamp DEFAULT now() NOT NULL
    )`);
  await d.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS "qrs_quote_stage_idx" ON quote_rating_stages ("quote_id", "stage_number")`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS pricing_override_signoffs (
      id serial PRIMARY KEY,
      "quote_id" integer NOT NULL UNIQUE,
      "rating_engine_premium" numeric(18,2) NOT NULL,
      "approved_premium" numeric(18,2) NOT NULL,
      "deviation_pct" numeric(7,2) NOT NULL,
      reason text NOT NULL,
      "approved_by" integer NOT NULL,
      "approved_by_tier" varchar(32) NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS uw_appetite_rules (
      id serial PRIMARY KEY,
      "coverage_type" varchar(32) NOT NULL,
      "rule_class" varchar(64) NOT NULL,
      "condition_field" varchar(64) NOT NULL,
      "condition_op" varchar(16) NOT NULL,
      "condition_value" text NOT NULL,
      decision varchar(16) NOT NULL,
      priority integer DEFAULT 100 NOT NULL,
      "is_active" boolean DEFAULT true NOT NULL,
      "reason_template" text,
      "created_by" integer,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )`);

  await d.execute(sql`
    CREATE TABLE IF NOT EXISTS audit_log (
      id serial PRIMARY KEY,
      "agentId" integer,
      action varchar(128) NOT NULL,
      resource varchar(128) NOT NULL,
      "resourceId" text,
      "ipAddress" text,
      "userAgent" text,
      status varchar(32) NOT NULL DEFAULT 'success',
      metadata jsonb,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  await d.execute(sql`
    INSERT INTO insurance_products (id, "productCode", name, "coverageType")
    VALUES (1, 'MOTOR-W25', 'W25 Motor Test', 'motor')`);

  await d.execute(sql`
    INSERT INTO rating_tables (id, "productCode", "coverageClass", "effectiveFrom", status, version)
    VALUES (1, 'MOTOR-W25', NULL, '2026-01-01', 'active', 1)`);
  await d.execute(sql`
    INSERT INTO rating_factors ("tableId", "factorType", "factorKey", value, "sortOrder")
    VALUES
      (1, 'base', 'rate', 0.03, 0),
      (1, 'base', 'min_premium', 5000, 99)`);

  await d.execute(sql`
    INSERT INTO uw_appetite_rules
      ("coverage_type", "rule_class", "condition_field", "condition_op", "condition_value", decision, priority, "reason_template")
    VALUES
      ('motor', 'vehicle_age', 'vehicleAgeYears', 'gt', '15', 'reject', 10, 'Vehicle age {{value}} years exceeds limit'),
      ('motor', 'high_si', 'sumInsured', 'gt', '50000000', 'refer', 20, 'High SI requires review')`);

  await d.execute(sql`INSERT INTO customers (id, status) VALUES (1, 'active'), (2, 'active')`);
}

beforeAll(async () => {
  await startPglite();
  await startFakeOllama();
  await createTablesAndSeed();
}, 60_000);

afterAll(async () => {
  pgliteChild?.kill();
  await new Promise((resolve) => ollamaServer?.close(resolve));
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
function makeCtx(role: string, userId = 1) {
  return {
    user: { id: userId, username: role, role, name: role, email: `${role}@t.io`, tenantId: 1 },
  };
}

describe("W25: tiered auto-bind authority (bindPolicy)", () => {
  it("agent caller: denied above ₦250k with audit row", async () => {
    const { insuranceWorkflowsRouter } = await import("../insuranceWorkflows");
    const agentCaller = insuranceWorkflowsRouter.createCaller(makeCtx("agent"));

    const d = await db();
    const [quote] = await d.insert((await import("../../../drizzle/schema.additions")).policyQuotes).values({
      customerId: 1,
      productId: 1,
      sumInsured: "500000",
      premiumAmount: "15000",
      totalPayable: "15000",
      status: "pending",
      validUntil: new Date(Date.now() + 7 * 86400000),
      metadata: { quoteRef: "QT-AGENT-HIGH", source: "test" },
    }).returning();

    await expect(
      agentCaller.bindPolicy({
        quoteRef: "QT-AGENT-HIGH",
        productId: 1,
        customerId: 1,
        startDate: new Date().toISOString(),
      })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const audits = await d.execute(
      (await import("drizzle-orm")).sql`SELECT * FROM audit_log WHERE action = 'BIND_AUTHORITY_DENIED'`
    );
    expect(((audits as unknown as { rows: unknown[] }).rows).length).toBeGreaterThanOrEqual(1);
  });

  it("senior (supervisor) caller: denied above ₦2m", async () => {
    const { insuranceWorkflowsRouter } = await import("../insuranceWorkflows");
    const seniorCaller = insuranceWorkflowsRouter.createCaller(makeCtx("supervisor"));

    const d = await db();
    const [quote] = await d.insert((await import("../../../drizzle/schema.additions")).policyQuotes).values({
      customerId: 1,
      productId: 1,
      sumInsured: "3000000",
      premiumAmount: "90000",
      totalPayable: "90000",
      status: "pending",
      validUntil: new Date(Date.now() + 7 * 86400000),
      metadata: { quoteRef: "QT-SENIOR-HIGH", source: "test" },
    }).returning();

    await expect(
      seniorCaller.bindPolicy({
        quoteRef: "QT-SENIOR-HIGH",
        productId: 1,
        customerId: 1,
        startDate: new Date().toISOString(),
      })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("CUO (admin) caller: allowed above ₦2m", async () => {
    const { insuranceWorkflowsRouter } = await import("../insuranceWorkflows");
    const adminCaller = insuranceWorkflowsRouter.createCaller(makeCtx("admin"));

    const d = await db();
    const [quote] = await d.insert((await import("../../../drizzle/schema.additions")).policyQuotes).values({
      customerId: 1,
      productId: 1,
      sumInsured: String(SUM_VALID),
      premiumAmount: "150000",
      totalPayable: "150000",
      status: "pending",
      validUntil: new Date(Date.now() + 7 * 86400000),
      metadata: { quoteRef: "QT-CUO-HIGH", source: "test" },
    }).returning();

    const result = await adminCaller.bindPolicy({
      quoteRef: "QT-CUO-HIGH",
      productId: 1,
      customerId: 1,
      startDate: new Date().toISOString(),
    });
    expect(result.policyNumber).toMatch(/^POL-/);
  });
});

describe("W25: pricing governance sign-off", () => {
  it("bind blocked when premium deviates without sign-off", async () => {
    const { insuranceWorkflowsRouter } = await import("../insuranceWorkflows");
    const adminCaller = insuranceWorkflowsRouter.createCaller(makeCtx("admin"));

    const d = await db();
    const [quote] = await d.insert((await import("../../../drizzle/schema.additions")).policyQuotes).values({
      customerId: 1,
      productId: 1,
      sumInsured: String(SUM_VALID),
      premiumAmount: "20000",
      totalPayable: "20000",
      status: "pending",
      validUntil: new Date(Date.now() + 7 * 86400000),
      metadata: { quoteRef: "QT-DEVIATE", source: "test", pricing: { ratingEnginePremium: 15000 } },
    }).returning();

    await expect(
      adminCaller.bindPolicy({
        quoteRef: "QT-DEVIATE",
        productId: 1,
        customerId: 1,
        startDate: new Date().toISOString(),
      })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const audits = await d.execute(
      (await import("drizzle-orm")).sql`SELECT * FROM audit_log WHERE action = 'BIND_PRICING_DEVIATION_DENIED'`
    );
    expect(((audits as unknown as { rows: unknown[] }).rows).length).toBeGreaterThanOrEqual(1);
  });

  it("bind allowed when sign-off exists for deviated premium", async () => {
    const { insuranceWorkflowsRouter } = await import("../insuranceWorkflows");
    const adminCaller = insuranceWorkflowsRouter.createCaller(makeCtx("admin"));

    const d = await db();
    const [quote] = await d.insert((await import("../../../drizzle/schema.additions")).policyQuotes).values({
      customerId: 1,
      productId: 1,
      sumInsured: String(SUM_VALID),
      premiumAmount: "20000",
      totalPayable: "20000",
      status: "pending",
      validUntil: new Date(Date.now() + 7 * 86400000),
      metadata: { quoteRef: "QT-DEVIATE-OK", source: "test", pricing: { ratingEnginePremium: 15000 } },
    }).returning();

    await d.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO pricing_override_signoffs
          ("quote_id", "rating_engine_premium", "approved_premium", "deviation_pct", reason, "approved_by", "approved_by_tier")
        VALUES (${quote.id}, 15000, 20000, 33.33, 'Commercial discount approved', 1, 'chief_underwriter')`
    );

    const result = await adminCaller.bindPolicy({
      quoteRef: "QT-DEVIATE-OK",
      productId: 1,
      customerId: 1,
      startDate: new Date().toISOString(),
    });
    expect(result.policyNumber).toMatch(/^POL-/);
  });
});

describe("W25: 6-stage rating persistence", () => {
  it("getQuote persists 6 rating stage rows", async () => {
    const { insuranceWorkflowsRouter } = await import("../insuranceWorkflows");
    const caller = insuranceWorkflowsRouter.createCaller(makeCtx("admin"));

    const result = await caller.getQuote({
      productId: 1,
      customerId: 1,
      coverageAmount: 1_000_000,
      startDate: new Date().toISOString(),
    });

    const d = await db();
    const stages = await d.execute(
      (await import("drizzle-orm")).sql`SELECT * FROM quote_rating_stages WHERE "quote_id" = ${result.quoteId} ORDER BY "stage_number"`
    );
    const rows = (stages as unknown as { rows: Array<{ stage_number: number; stage_name: string; output_amount: string }> }).rows;
    expect(rows.length).toBe(6);
    expect(rows[0].stage_name).toBe("base_rate");
    expect(rows[1].stage_name).toBe("factor_loadings");
    expect(rows[2].stage_name).toBe("experience_credibility");
    expect(rows[3].stage_name).toBe("expense_profit_load");
    expect(rows[4].stage_name).toBe("discounts");
    expect(rows[5].stage_name).toBe("final_premium");
    expect(Number(rows[0].output_amount)).toBeCloseTo(30000, 2);
    expect(Number(rows[5].output_amount)).toBeCloseTo(30150, 2);
  });
});

describe("W25: appetite-as-data in runUnderwritingCheck", () => {
  it("rejects when appetite rule matches reject condition", async () => {
    const { runUnderwritingCheck } = await import("../../journey-activities");
    const result = await runUnderwritingCheck({
      customerId: 1,
      productId: 1,
      sumInsured: SUM_VALID,
      riskFactors: { vehicleAgeYears: 20 },
    });
    expect(result.approved).toBe(false);
    expect(result.riskCategory).toBe("declined");
    expect(result.conditions.some((c: string) => c.includes("Appetite rule"))).toBe(true);
  });

  it("refers when appetite rule matches refer condition", async () => {
    const { runUnderwritingCheck } = await import("../../journey-activities");
    const result = await runUnderwritingCheck({
      customerId: 1,
      productId: 1,
      sumInsured: 60_000_000,
      riskFactors: { vehicleAgeYears: 5 },
    });
    expect(result.approved).toBe(false);
    expect(result.riskCategory).toBe("referred");
    expect(result.conditions.some((c: string) => c.includes("High SI requires review"))).toBe(true);
  });

  it("accepts when no appetite rule matches (fail-closed: no rules for unknown LoB → refer)", async () => {
    const { runUnderwritingCheck } = await import("../../journey-activities");
    const d = await db();
    await d.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO insurance_products (id, "productCode", name, "coverageType")
        VALUES (2, 'LIFE-W25', 'W25 Life Test', 'life')`
    );
    const result = await runUnderwritingCheck({
      customerId: 1,
      productId: 2,
      sumInsured: SUM_VALID,
      riskFactors: {},
    });
    expect(result.approved).toBe(false);
    expect(result.riskCategory).toBe("referred");
    expect(result.conditions.some((c: string) => c.includes("No appetite rules configured"))).toBe(true);
  });
});
