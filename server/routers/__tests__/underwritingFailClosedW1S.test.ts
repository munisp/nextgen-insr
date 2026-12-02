/**
 * underwritingFailClosedW1S.test.ts — 2026-11-29 (W1-S)
 *
 * Real-behavior PGlite tests for the CRITICAL underwriting fail-open fix
 * (bizrules-audit §4 / Top-20 #10): runUnderwritingCheck
 * (server/journey-activities.ts) previously fell back to a FABRICATED
 * heuristic score (riskScore = 30 + claimCount*10) whenever the Ollama LLM
 * was down or returned unparseable output — and then APPROVED policies on
 * that score. The fallback is removed; the activity now fails CLOSED:
 *
 *   - LLM unavailable  → approved=false, riskCategory "referred",
 *     riskScore NULL, suggestedPremium NULL, scoreSource "none",
 *     referred=true, and a DURABLE underwriting_applications row with
 *     status "referred" and NULL riskScore (the manual-review queue entry).
 *   - LLM unparseable  → same referral contract ("unparseable" reason).
 *   - LLM healthy      → score comes from the parsed response
 *     (scoreSource "ollama"), decision + audit row persisted as before.
 *   - KYC inactive     → hard "declined" even with the scorer down (the
 *     fail-closed identity rule never depended on the LLM), NULL score
 *     persisted honestly.
 *
 * No mocks on the production path: OLLAMA_URL points at a REAL local HTTP
 * server whose behavior is keyed on the request payload — it returns valid
 * JSON for one sum insured, garbage for another, and resets the TCP
 * connection for a third (a genuine network failure → "AI_UNAVAILABLE").
 * The DB is real embedded PostgreSQL (pgliteServer.mjs), same harness as
 * premiumTopUpTigerBeetleAuthz.test.ts.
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

const CUSTOMER_ACTIVE = 9301;
const CUSTOMER_KYC_PENDING = 9302;

// Sum-insured values the fake Ollama keys its behavior on.
const SUM_VALID = 5_000_000; // → valid JSON score
const SUM_GARBAGE = 1_000_000; // → unparseable response
const SUM_DOWN = 9_000_000; // → TCP reset (fetch throws)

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
  const script = path.resolve(
    __dirname,
    "../../../tests/integration/setup/pgliteServer.mjs"
  );
  pgliteChild = spawn(process.execPath, [script], {
    env: { ...process.env, PGLITE_PORT: String(PG_PORT) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("PGlite start timeout")), 30_000);
    pgliteChild!.stdout!.on("data", d => {
      if (String(d).includes("PGLITE_READY")) {
        clearTimeout(to);
        resolve();
      }
    });
    pgliteChild!.on("exit", c => reject(new Error(`pglite exited ${c}`)));
  });
  process.env.POSTGRES_URL = PG_URL;
}

async function startFakeOllama(): Promise<void> {
  const port = await probeFreePort();
  ollamaServer = createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      if (body.includes(SUM_DOWN.toLocaleString())) {
        // Genuine network failure — the client fetch throws, exactly like an
        // Ollama outage.
        req.socket.destroy();
        return;
      }
      const ok = body.includes(SUM_VALID.toLocaleString());
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          response: ok
            ? 'Some prose {"score": 12, "category": "low", "conditions": ["standard terms"]} trailing'
            : "the model rambled without any JSON at all",
        })
      );
    });
  });
  await new Promise<void>(resolve => ollamaServer!.listen(port, "127.0.0.1", resolve));
  // Must be set BEFORE journey-activities (and its env registry) is imported.
  process.env.OLLAMA_URL = `http://127.0.0.1:${port}`;
}

async function createTablesAndSeed() {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  // 2026-11-30 (W3-B fix2, verifier CI finding): EVERY projection below is
  // now column-for-column the REAL drizzle schema (types included) — a
  // varchar stand-in for a real enum/camelCase column is mockware that
  // passes locally and throws 42703 in CI. Enum types created from the
  // real pgEnum declarations.
  // runUnderwritingCheck projects customers {id, status} only (2026-11-29,
  // W1-S — see the procedure), so the projection is exactly those columns.
  // status type = real customerStatusEnum (schema.ts customerStatusEnum).
  await db.execute(sql`
    DO $$ BEGIN CREATE TYPE customer_status AS ENUM ('pending_kyc', 'active', 'suspended', 'blacklisted'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS customers (
      id serial PRIMARY KEY,
      status customer_status NOT NULL DEFAULT 'pending_kyc'
    )`);

  // claims projection: claimantId/status are the columns the claims-count
  // query touches; types = real schema (integer NOT NULL, claimStatusEnum).
  await db.execute(sql`
    DO $$ BEGIN CREATE TYPE claim_status AS ENUM ('submitted', 'under_review', 'investigation', 'approved', 'partially_approved', 'rejected', 'paid', 'closed', 'appealed', 'escalated', 'pending_adjudication'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claims (
      id serial PRIMARY KEY,
      "claimantId" integer NOT NULL,
      status claim_status NOT NULL DEFAULT 'submitted'
    )`);

  // Faithful projection of underwriting_applications columns the activity
  // writes (drizzle/schema.additions.ts:377).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS underwriting_applications (
      id serial PRIMARY KEY,
      "applicationRef" varchar(128) NOT NULL,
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
      "applicationData" jsonb,
      "aiRiskAssessment" jsonb,
      "tenantId" varchar(64),
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    INSERT INTO customers (id, status) VALUES
      (${CUSTOMER_ACTIVE}, 'active'),
      (${CUSTOMER_KYC_PENDING}, 'pending_kyc')`);

  // 2026-11-30 (W3-B, premium-calculator consolidation — dated contract
  // change): runUnderwritingCheck no longer computes a hardcoded 2% rate;
  // it prices via the canonical server/lib/ratingEngine.ts against filed
  // rating tables and REFERS when none exist. These projection tables +
  // seeds supply the REAL filed-rate path (a 2% base rate is seeded so the
  // happy-path premium stays numerically comparable — now computed by the
  // engine, not the formula).
  // Real insurance_products (schema.ts:4809): the activity selects
  // "coverageType" — a coverage_type pgEnum, camelCase-quoted. The fix0
  // projection (coverage_type varchar) threw 42703 in CI.
  await db.execute(sql`
    DO $$ BEGIN CREATE TYPE coverage_type AS ENUM ('life', 'health', 'motor', 'property', 'liability', 'marine', 'aviation', 'agriculture', 'credit', 'travel', 'micro', 'group_life', 'annuity', 'pension'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      "coverageType" coverage_type NOT NULL
    )`);
  // Real rating_tables (schema.ts:6433): coverageClass/naicomFilingRef are
  // TEXT, tenantId is INTEGER, version has NO default (supplied on insert),
  // and there is NO `draft` boolean (fix0 hallucinated it).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rating_tables (
      id serial PRIMARY KEY,
      "productCode" text,
      "coverageClass" text,
      "effectiveFrom" timestamp NOT NULL,
      "effectiveTo" timestamp,
      status varchar(16) NOT NULL DEFAULT 'draft',
      version integer NOT NULL,
      "filedBy" integer,
      "approvedBy" integer,
      "naicomFilingRef" text,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  // Real rating_factors (schema.ts:6456): tenantId INTEGER, sortOrder has
  // NO default (supplied on insert).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rating_factors (
      id serial PRIMARY KEY,
      "tableId" integer NOT NULL,
      "factorType" varchar(32) NOT NULL,
      "factorKey" text NOT NULL,
      value numeric(18,6) NOT NULL,
      "minClamp" numeric(18,6),
      "maxClamp" numeric(18,6),
      "sortOrder" integer NOT NULL,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    INSERT INTO insurance_products (id, "coverageType") VALUES (11, 'motor')`);
  await db.execute(sql`
    INSERT INTO rating_tables (id, "productCode", "coverageClass", "effectiveFrom", status, version)
    VALUES (1, 'MOTOR-STD', 'motor', '2020-01-01', 'active', 1)`);
  await db.execute(sql`
    INSERT INTO rating_factors ("tableId", "factorType", "factorKey", value, "sortOrder")
    VALUES (1, 'base', 'rate', '0.02', 0)`);

  // W25 (2026-12-04): appetite-as-data — uw_appetite_rules must exist in
  // every PGlite mirror that touches runUnderwritingCheck (which now calls
  // evaluateAppetite). A catch-all accept rule for motor preserves the
  // pre-existing test contract: valid LLM score + no hard rule violations
  // → approved with the LLM's category. Fail-closed without rules is the
  // post-migration behavior; legacy tests get an explicit accept rule.
  await db.execute(sql`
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
  await db.execute(sql`
    INSERT INTO uw_appetite_rules
      ("coverage_type", "rule_class", "condition_field", "condition_op", "condition_value", decision, priority, "reason_template")
    VALUES
      ('motor', 'default_accept', 'sumInsured', 'lte', '50000000', 'accept', 999, 'Within appetite')`);
}

async function uwRows(customerId: number): Promise<any[]> {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = (await getDb())!;
  const r = await db.execute(
    sql`SELECT * FROM underwriting_applications WHERE "customerId" = ${customerId} ORDER BY id`
  );
  return (r as any).rows ?? (r as any);
}

let runUnderwritingCheck: (
  input: { customerId: number; productId?: number; sumInsured: number }
) => Promise<any>;

beforeAll(async () => {
  await startPglite();
  await startFakeOllama();
  await createTablesAndSeed();
  ({ runUnderwritingCheck } = await import("../../journey-activities"));
}, 60_000);

afterAll(async () => {
  pgliteChild?.kill();
  await new Promise(resolve => ollamaServer?.close(resolve));
});

describe("runUnderwritingCheck fail-closed LLM fallback (2026-11-29, W1-S)", () => {
  it("LLM UNAVAILABLE (TCP reset) → referred to manual review, NULL score, durable referral row", async () => {
    const r = await runUnderwritingCheck({
      customerId: CUSTOMER_ACTIVE,
      productId: 11,
      sumInsured: SUM_DOWN,
    });
    expect(r.approved).toBe(false);
    expect(r.referred).toBe(true);
    expect(r.scoreSource).toBe("none");
    expect(r.riskCategory).toBe("referred");
    // The old contract would have returned the fabricated 30 + claims*10.
    expect(r.riskScore).toBeNull();
    expect(r.suggestedPremium).toBeNull();
    expect(r.conditions[0]).toMatch(/unavailable/i);
    expect(r.conditions[0]).toMatch(/manual underwriting review/i);

    const rows = await uwRows(CUSTOMER_ACTIVE);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("referred");
    expect(rows[0].riskCategory).toBe("referred");
    expect(rows[0].riskScore).toBeNull(); // honest: no score exists
  });

  it("LLM UNPARSEABLE → referred (not a fabricated score)", async () => {
    const r = await runUnderwritingCheck({
      customerId: CUSTOMER_ACTIVE,
      productId: 11,
      sumInsured: SUM_GARBAGE,
    });
    expect(r.approved).toBe(false);
    expect(r.referred).toBe(true);
    expect(r.scoreSource).toBe("none");
    expect(r.riskScore).toBeNull();
    expect(r.conditions[0]).toMatch(/unparseable/i);

    const rows = await uwRows(CUSTOMER_ACTIVE);
    expect(rows).toHaveLength(2);
    expect(rows[1].status).toBe("referred");
    expect(rows[1].riskScore).toBeNull();
  });

  it("LLM HEALTHY → score from the parsed response (scoreSource ollama), approved, durable decision row", async () => {
    const r = await runUnderwritingCheck({
      customerId: CUSTOMER_ACTIVE,
      productId: 11,
      sumInsured: SUM_VALID,
    });
    expect(r.approved).toBe(true);
    expect(r.referred).toBe(false);
    expect(r.scoreSource).toBe("ollama");
    expect(r.riskScore).toBe(12);
    expect(r.riskCategory).toBe("low");
    expect(r.suggestedPremium).toBeGreaterThan(0);

    const rows = await uwRows(CUSTOMER_ACTIVE);
    expect(rows).toHaveLength(3);
    expect(rows[2].status).toBe("approved");
    expect(Number(rows[2].riskScore)).toBe(12);
  });

  it("NO FILED RATE for the product's class → honest referral, never a 2% fallback (W3-B)", async () => {
    // productId 12 has no insurance_products row → no coverage class → no
    // rating table → RatingUnavailableError → referred (fail-closed).
    const r = await runUnderwritingCheck({
      customerId: CUSTOMER_ACTIVE,
      productId: 12,
      sumInsured: SUM_VALID,
    });
    expect(r.approved).toBe(false);
    expect(r.referred).toBe(true);
    expect(r.suggestedPremium).toBeNull();
    expect(String(r.declineReason)).toMatch(/rating|filed/i);

    const rows = await uwRows(CUSTOMER_ACTIVE);
    expect(rows).toHaveLength(4);
    expect(rows[3].status).toBe("referred");
  });

  it("KYC INACTIVE with the scorer down → hard declined (identity rule needs no LLM), NULL score persisted", async () => {
    const r = await runUnderwritingCheck({
      customerId: CUSTOMER_KYC_PENDING,
      productId: 11,
      sumInsured: SUM_DOWN,
    });
    expect(r.approved).toBe(false);
    expect(r.referred).toBe(false);
    expect(r.riskCategory).toBe("declined");
    expect(r.conditions[0]).toMatch(/KYC/);

    const rows = await uwRows(CUSTOMER_KYC_PENDING);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("declined");
    expect(rows[0].riskScore).toBeNull();
  });
});
