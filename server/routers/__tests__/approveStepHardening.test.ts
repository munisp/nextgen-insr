/**
 * approveStepHardening.test.ts — W5-C (2026-12-01)
 *
 * Real-behavior PGlite tests for the W5-C approveStep hardening in
 * server/routers/insuranceJourneyOrchestratorV2.ts (was a bare
 * protectedProcedure — any authenticated user could approve any workflow's
 * manual-review step; underwriting-audit §1.2.8):
 *   1. anonymous caller → UNAUTHORIZED
 *   2. plain user (no staff role, no underwriter stakeholder) → FORBIDDEN
 *   3. staff approval on a non-UW journey (no sumInsured in the snapshot)
 *      signals the workflow and writes an audit row
 *   4. maker-checker band (sumInsured ₦120M → chief band, matrix-seeded):
 *      first staff approval records a maker audit row WITHOUT signalling;
 *      the same identity cannot countersign (MAKER_CHECKER_VIOLATION);
 *      a distinct staff identity signals and writes the checker audit row
 *
 * The Temporal client is the only mocked boundary (no Temporal server in the
 * unit suite) — the signal spy asserts whether the workflow was signalled.
 * Everything else (role gate, stakeholder lookup, authority-matrix threshold,
 * maker/checker audit rows in real SQL) is exercised against PGlite.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

// ── Mocked boundary: Temporal ────────────────────────────────────────────────
const { signalSpy } = vi.hoisted(() => ({ signalSpy: vi.fn() }));
vi.mock("../../temporal", () => ({
  getTemporalClient: () =>
    Promise.resolve({
      workflow: { getHandle: () => ({ signal: signalSpy }) },
    }),
}));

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

async function createTablesAndSeed() {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  await db.execute(sql`
    CREATE TYPE insurance_stakeholder_role AS ENUM
      ('policyholder','beneficiary','broker','underwriter','claims_adjuster',
       'actuary','compliance_officer','regulator','reinsurer','agent',
       'supervisor','admin','super_admin')`);
  await db.execute(sql`CREATE TYPE audit_status AS ENUM ('success','failure','warning')`);
  await db.execute(sql`
    CREATE TYPE coverage_type AS ENUM
      ('life','health','motor','property','liability','marine','aviation',
       'agriculture','credit','travel','micro','group_life','annuity','pension')`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS journey_executions (
      id serial PRIMARY KEY,
      journey_id text NOT NULL,
      journey_name text NOT NULL,
      workflow_id text NOT NULL UNIQUE,
      run_id text,
      triggered_by integer,
      input_snapshot jsonb,
      status text NOT NULL DEFAULT 'running',
      current_step text DEFAULT 'initializing',
      result_snapshot jsonb,
      error_message text,
      started_at timestamp with time zone DEFAULT now(),
      completed_at timestamp with time zone,
      duration_ms integer,
      idempotency_key text UNIQUE,
      scheduled boolean NOT NULL DEFAULT false,
      schedule_id text,
      metadata jsonb DEFAULT '{}'
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS stakeholder_profiles (
      id serial PRIMARY KEY,
      "userId" integer NOT NULL UNIQUE,
      role insurance_stakeholder_role NOT NULL,
      "licenseNumber" varchar(128),
      "licenseExpiry" timestamp,
      specializations json,
      "maxClaimAuthority" numeric(18,2),
      "isActive" boolean NOT NULL DEFAULT true,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  // audit_log projection is column-for-column with drizzle/schema.ts
  // (auditLog) — including "redactedAt" (schema.ts:577, OPS-4 tombstone):
  // the maker-lookup full-row select() and the insert column list both
  // reference it. 2026-12-01 (W5-C fix1, F1).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS audit_log (
      id bigserial PRIMARY KEY,
      "agentId" integer,
      action varchar(128) NOT NULL,
      resource varchar(64),
      "resourceId" varchar(64),
      "ipAddress" varchar(45),
      "userAgent" varchar(256),
      status audit_status DEFAULT 'success',
      metadata json,
      "tenantId" integer,
      "prevHash" varchar(64),
      "entryHash" varchar(64),
      "redactedAt" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);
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
    CREATE TABLE IF NOT EXISTS uw_authority_matrix (
      id serial PRIMARY KEY,
      coverage_type varchar(32) NOT NULL,
      tier varchar(32) NOT NULL,
      max_sum_insured numeric(18,2) NOT NULL,
      requires_maker_checker boolean NOT NULL DEFAULT false,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    INSERT INTO uw_authority_matrix (coverage_type, tier, max_sum_insured, requires_maker_checker) VALUES
      ('ALL', 'junior_underwriter', 5000000, false),
      ('ALL', 'senior_underwriter', 50000000, false),
      ('ALL', 'chief_underwriter', 250000000, true),
      ('ALL', 'board', 999999999999.99, true)`);

  await db.execute(sql`
    INSERT INTO insurance_products (id, "productCode", name, "coverageType")
    VALUES (101, 'MTR-COMP', 'Comprehensive Motor', 'motor')`);

  // WF-GENERIC: no sumInsured in the snapshot (non-UW journey).
  // WF-LARGE:   ₦120M motor UW review → chief band → maker-checker.
  await db.execute(sql`
    INSERT INTO journey_executions (journey_id, journey_name, workflow_id, input_snapshot) VALUES
      ('J02', 'Policy Purchase', 'WF-GENERIC', '{"customerId": 501}'::jsonb),
      ('J19', 'Manual UW Review', 'WF-LARGE', '{"customerId": 502, "productId": 101, "sumInsured": 120000000}'::jsonb)`);
}

type Caller = ReturnType<
  (typeof import("../insuranceJourneyOrchestratorV2"))["insuranceJourneyOrchestratorV2Router"]["createCaller"]
>;
let staffCaller: Caller; // admin, sub kc-staff-1
let staff2Caller: Caller; // admin, sub kc-staff-2 (distinct checker)
let plainCaller: Caller;
let anonCaller: Caller;

function uwUser(id: number, role: string, sub: string) {
  return {
    id,
    openId: `open-${id}`,
    email: `user${id}@insureportal.ng`,
    name: `User ${id}`,
    loginMethod: "keycloak",
    role,
    keycloakSub: sub,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  } as never;
}

let dbRef: NonNullable<Awaited<ReturnType<(typeof import("../../db"))["getDb"]>>>;

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();
  const { getDb } = await import("../../db");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");
  dbRef = db;
  const { insuranceJourneyOrchestratorV2Router } = await import("../insuranceJourneyOrchestratorV2");
  staffCaller = insuranceJourneyOrchestratorV2Router.createCaller(
    makeAuthenticatedCtx({ user: uwUser(99, "admin", "kc-staff-1") })
  );
  staff2Caller = insuranceJourneyOrchestratorV2Router.createCaller(
    makeAuthenticatedCtx({ user: uwUser(98, "admin", "kc-staff-2") })
  );
  plainCaller = insuranceJourneyOrchestratorV2Router.createCaller(
    makeAuthenticatedCtx({ user: uwUser(7, "user", "kc-plain-1") })
  );
  anonCaller = insuranceJourneyOrchestratorV2Router.createCaller(makeUnauthenticatedCtx());
}, 60_000);

afterAll(async () => {
  pgliteChild?.kill();
});

describe("approveStep hardening (W5-C)", () => {
  it("rejects anonymous callers (UNAUTHORIZED)", async () => {
    await expect(
      anonCaller.approveStep({ workflowId: "WF-GENERIC", stepId: "review" })
    ).rejects.toThrow(/UNAUTHORIZED|Unauthorized|login/i);
  });

  it("rejects plain users with no staff role or underwriter profile (FORBIDDEN)", async () => {
    await expect(
      plainCaller.approveStep({ workflowId: "WF-GENERIC", stepId: "review" })
    ).rejects.toThrow(/FORBIDDEN|staff|underwriter/i);
    expect(signalSpy).not.toHaveBeenCalled();
  });

  it("staff approval on a non-UW journey signals and audits", async () => {
    const result = await staffCaller.approveStep({ workflowId: "WF-GENERIC", stepId: "review" });
    expect(result.success).toBe(true);
    expect(signalSpy).toHaveBeenCalledWith("approveStep", { stepId: "review", approvedBy: 99 });
    const { sql } = await import("drizzle-orm");
    const rows = await dbRef.execute(sql`
      SELECT action FROM audit_log
      WHERE resource = 'journey_execution' AND "resourceId" = 'WF-GENERIC'`);
    expect(JSON.stringify(rows)).toContain("uw.journey_step_approved");
  });

  it("maker-checker band: first approval records maker without signalling; distinct checker signals", async () => {
    signalSpy.mockClear();
    const maker = await staffCaller.approveStep({ workflowId: "WF-LARGE", stepId: "manual-uw" });
    expect(maker.success).toBe(false);
    expect(maker.makerRecorded).toBe(true);
    expect(signalSpy).not.toHaveBeenCalled();

    // SoD: same identity cannot countersign its own maker decision.
    await expect(
      staffCaller.approveStep({ workflowId: "WF-LARGE", stepId: "manual-uw" })
    ).rejects.toThrow(/MAKER_CHECKER_VIOLATION/);
    expect(signalSpy).not.toHaveBeenCalled();

    // Distinct staff identity → checker path signals + audits.
    const checked = await staff2Caller.approveStep({ workflowId: "WF-LARGE", stepId: "manual-uw" });
    expect(checked.success).toBe(true);
    expect(signalSpy).toHaveBeenCalledWith("approveStep", { stepId: "manual-uw", approvedBy: 98 });
    const { sql } = await import("drizzle-orm");
    const rows = await dbRef.execute(sql`
      SELECT action FROM audit_log
      WHERE resource = 'journey_execution' AND "resourceId" = 'WF-LARGE' ORDER BY id`);
    const actions = JSON.stringify(rows);
    expect(actions).toContain("uw.journey_approval_maker");
    expect(actions).toContain("uw.journey_step_approved_checker");
  });
});
