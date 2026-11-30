/**
 * underwritingReferrals.test.ts — W5-C (2026-12-01)
 *
 * Real-behavior PGlite tests for server/routers/underwritingReferrals.ts
 * (referral queue + decision capture, authority matrix, guideline packs,
 * maker-checker, auto-cession hook). Harness pattern follows
 * memberReferrals.test.ts (R3-fix-ci): real embedded PostgreSQL (PGlite wire
 * protocol), minimal table projections matching exactly the columns the
 * router selects, real SQL execution — no in-memory drizzle fakes.
 *
 * The ONLY mocked boundary is server/journey-activities (the W3-B cession
 * engine's TigerBeetle network call): success/failure is controlled per-test
 * so both the completed-cession and the queue+fail-loud paths are exercised.
 * Everything else (authority resolution, guideline enforcement, maker-checker
 * SoD, status flips, decision audit rows, cession queue rows) runs against
 * real SQL.
 *
 * Scenarios:
 *   1.  anonymous caller → UNAUTHORIZED (protectedProcedure)
 *   2.  plain user (no staff role, no underwriter stakeholder) → FORBIDDEN
 *   3.  queue lists decidable referrals oldest-first with SLA fields;
 *       terminal rows never appear
 *   4.  approve happy path (admin/chief, small SI) → application flips to
 *       'approved' with finalPremium/underwriterId/reviewedAt; decision row
 *       stage 'single' stamped with authority tier + guideline pack version
 *   5.  approve over authority (junior underwriter, ₦40M) → FORBIDDEN
 *       AUTHORITY_EXCEEDED; application stays 'referred' (fail-closed)
 *   6.  maker-checker band (₦120M, chief band): first approval records a
 *       maker decision WITHOUT flipping the application; same-identity
 *       checker → FORBIDDEN (SoD); distinct chief checker → approved,
 *       stage 'checker'
 *   7.  decline writes 'declined' + decision row (any gated underwriter)
 *   8.  guideline violation (micro SI ₦3M > ₦2M NAICOM pack cap) →
 *       BAD_REQUEST GUIDELINE_VIOLATION, still 'referred'
 *   9.  terminal regression: deciding an already-approved row → CONFLICT
 *   10. auto-cession: SI above treaty retention → cession row queued and
 *       completed when the transfer succeeds
 *   11. reinsurer outage: transfer throws → approval STILL succeeds, cession
 *       row status 'failed' with last_error (queue + fail-loud);
 *       retryFailedCessions completes it once the boundary recovers
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

// ── Mocked boundary: the W3-B cession engine's TB network call ──────────────
const { transferMock, calculateMock } = vi.hoisted(() => ({
  transferMock: vi.fn(),
  calculateMock: vi.fn(),
}));
vi.mock("../../journey-activities", () => ({
  calculateReinsuranceCession: (input: unknown) =>
    calculateMock(input) as Promise<Record<string, number>>,
  transferReinsurancePremium: (input: unknown) =>
    transferMock(input) as Promise<Record<string, unknown>>,
}));

// Unit-test env: no Permify sidecar (same pattern as memberReferrals).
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

/**
 * Minimal tables carrying exactly the columns the router/libs project.
 * underwriting_applications / insurance_products / stakeholder_profiles /
 * reinsurance_treaties are selected with full-row projections, so they carry
 * every schema column (drizzle/schema.ts, drizzle/schema.additions.ts).
 * The uw_* tables mirror drizzle/0103_w5c_uw.sql (kept column-identical).
 */
async function createTablesAndSeed() {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  await db.execute(sql`
    CREATE TYPE coverage_type AS ENUM
      ('life','health','motor','property','liability','marine','aviation',
       'agriculture','credit','travel','micro','group_life','annuity','pension')`);
  await db.execute(sql`
    CREATE TYPE insurance_stakeholder_role AS ENUM
      ('policyholder','beneficiary','broker','underwriter','claims_adjuster',
       'actuary','compliance_officer','regulator','reinsurer','agent',
       'supervisor','admin','super_admin')`);
  await db.execute(sql`
    CREATE TYPE reinsurance_type AS ENUM
      ('proportional','non_proportional','quota_share','surplus',
       'excess_of_loss','stop_loss','catastrophe')`);
  await db.execute(sql`CREATE TYPE audit_status AS ENUM ('success','failure','warning')`);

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
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS reinsurance_treaties (
      id serial PRIMARY KEY,
      "treatyNumber" varchar(64) NOT NULL UNIQUE,
      "reinsurerId" integer,
      "reinsurerName" varchar(256) NOT NULL,
      type reinsurance_type NOT NULL,
      "coverageType" coverage_type,
      "retentionLimit" numeric(18,2),
      "cessionLimit" numeric(18,2),
      "cessionPercentage" numeric(7,4),
      "premiumRate" numeric(5,4),
      "startDate" timestamp NOT NULL,
      "endDate" timestamp,
      "isActive" boolean DEFAULT true,
      terms json,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  // audit_log projection is column-for-column with drizzle/schema.ts
  // (auditLog) — including "redactedAt" (schema.ts:577, OPS-4 tombstone):
  // drizzle's full-row select() on auditLog (approveStep maker lookup) and
  // the insert column list both reference it. 2026-12-01 (W5-C fix1, F1).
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
    CREATE TABLE IF NOT EXISTS fluvio_event_log (
      id serial PRIMARY KEY,
      topic varchar(128) NOT NULL,
      partition integer,
      "offset" integer,
      key varchar(256),
      payload json,
      "processedAt" timestamp NOT NULL DEFAULT now(),
      status varchar(32) NOT NULL DEFAULT 'processed',
      "errorMessage" text,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  // ── W5-C tables (column-identical to drizzle/0103_w5c_uw.sql) ────────────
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
    CREATE TABLE IF NOT EXISTS uw_underwriter_tiers (
      id serial PRIMARY KEY,
      user_id integer NOT NULL UNIQUE,
      tier varchar(32) NOT NULL,
      granted_by integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS uw_guideline_packs (
      id serial PRIMARY KEY,
      coverage_type varchar(32) NOT NULL,
      version integer NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'active',
      rules jsonb NOT NULL,
      created_by integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS uw_referral_decisions (
      id serial PRIMARY KEY,
      application_id integer NOT NULL,
      application_ref varchar(128) NOT NULL,
      decision varchar(24) NOT NULL,
      stage varchar(16) NOT NULL DEFAULT 'single',
      checker_of_decision_id integer,
      reason text NOT NULL,
      decided_by integer NOT NULL,
      decided_by_sub varchar(128) NOT NULL,
      authority_tier varchar(32) NOT NULL,
      guideline_pack_id integer,
      final_premium numeric(15,2),
      loading_pct numeric(5,2),
      created_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS uw_cession_queue (
      id serial PRIMARY KEY,
      cession_ref varchar(128) NOT NULL UNIQUE,
      application_id integer,
      policy_id integer,
      treaty_id integer NOT NULL,
      coverage_type varchar(32),
      sum_insured numeric(18,2) NOT NULL,
      retention_limit numeric(18,2) NOT NULL,
      cession_amount numeric(18,2) NOT NULL,
      cession_premium numeric(18,2) NOT NULL,
      cession_percentage numeric(7,2) NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      last_error text,
      tb_transfer_id varchar(128),
      created_at timestamp NOT NULL DEFAULT now(),
      processed_at timestamp
    )`);

  // ── Seeds ────────────────────────────────────────────────────────────────
  // Authority matrix: the 'ALL' fallback band from 0103 (junior ₦5M /
  // senior ₦50M / chief ₦250M + maker-checker / board).
  await db.execute(sql`
    INSERT INTO uw_authority_matrix (coverage_type, tier, max_sum_insured, requires_maker_checker) VALUES
      ('ALL', 'junior_underwriter', 5000000, false),
      ('ALL', 'senior_underwriter', 50000000, false),
      ('ALL', 'chief_underwriter', 250000000, true),
      ('ALL', 'board', 999999999999.99, true)`);
  // Guideline packs: motor (loading ≤75%, SI ≤ ₦150M) and micro (NAICOM ₦2M cap).
  await db.execute(sql`
    INSERT INTO uw_guideline_packs (coverage_type, version, status, rules) VALUES
      ('motor', 1, 'active', '{"requiredDocs":["vehicle_registration"],"loadingPctBounds":{"min":0,"max":75},"maxSumInsured":150000000,"declineTriggers":["si_above_150m"],"referralTriggers":[],"regulatoryNotes":["NAICOM Motor Insurance (Third Party) Act 2023"]}'::jsonb),
      ('micro', 1, 'active', '{"requiredDocs":["simplified_proposal_form"],"loadingPctBounds":{"min":0,"max":25},"maxSumInsured":2000000,"declineTriggers":["si_above_2m_naicom_cap"],"referralTriggers":[],"regulatoryNotes":["NAICOM microinsurance guidelines: SI capped at ₦2M"]}'::jsonb)`);

  await db.execute(sql`
    INSERT INTO insurance_products (id, "productCode", name, "coverageType") VALUES
      (101, 'MTR-COMP', 'Comprehensive Motor', 'motor'),
      (102, 'MIC-SAVE', 'Micro Savings Life', 'micro')`);

  // Referral population:
  //  1 motor ₦2M    — approvable by anyone gated (junior band)
  //  2 motor ₦40M   — requires senior band (junior over-authority test)
  //  3 motor ₦120M  — chief band, maker-checker
  //  4 micro ₦3M    — above the NAICOM ₦2M pack cap (guideline violation)
  //  5 motor ₦20M   — above the ₦10M treaty retention (auto-cession)
  //  6 motor ₦1M    — pre-approved terminal row (regression test)
  await db.execute(sql`
    INSERT INTO underwriting_applications
      (id, "applicationRef", "customerId", "productId", status, "riskCategory", "sumInsured", "proposedPremium", "decisionAt") VALUES
      (1, 'UW-REF-SMALL',  501, 101, 'referred', 'referred', 2000000,   50000,  now()),
      (2, 'UW-REF-MID',    502, 101, 'referred', 'referred', 40000000,  800000, now()),
      (3, 'UW-REF-LARGE',  503, 101, 'referred', 'referred', 120000000, 3000000, now()),
      (4, 'UW-REF-MICRO',  504, 102, 'referred', 'referred', 3000000,   20000,  now()),
      (5, 'UW-REF-CEDE',   505, 101, 'referred', 'referred', 20000000,  400000, now()),
      (6, 'UW-REF-DONE',   506, 101, 'approved', 'low',      1000000,   30000,  now())`);

  // Treaty: motor surplus, ₦10M retention, active.
  await db.execute(sql`
    INSERT INTO reinsurance_treaties
      (id, "treatyNumber", "reinsurerName", type, "coverageType", "retentionLimit", "startDate", "isActive") VALUES
      (9, 'TRY-MTR-2026', 'Continental Re', 'surplus', 'motor', 10000000, '2026-01-01T00:00:00Z', true)`);

  // Junior underwriter stakeholder (user 2) — no tier grant → junior default.
  await db.execute(sql`
    INSERT INTO stakeholder_profiles ("userId", role, "isActive") VALUES
      (2, 'underwriter', true)`);
}

// ── Callers ──────────────────────────────────────────────────────────────────
type Caller = ReturnType<
  (typeof import("../underwritingReferrals"))["underwritingReferralsRouter"]["createCaller"]
>;
let adminCaller: Caller; // id 99 — platform admin → chief_underwriter band
let admin2Caller: Caller; // id 98 — second admin (distinct checker identity)
let juniorCaller: Caller; // id 2 — underwriter stakeholder, junior default
let plainCaller: Caller; // id 7 — no staff role, no stakeholder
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
  const { underwritingReferralsRouter } = await import("../underwritingReferrals");
  adminCaller = underwritingReferralsRouter.createCaller(
    makeAuthenticatedCtx({ user: uwUser(99, "admin", "kc-admin-1") })
  );
  admin2Caller = underwritingReferralsRouter.createCaller(
    makeAuthenticatedCtx({ user: uwUser(98, "admin", "kc-admin-2") })
  );
  juniorCaller = underwritingReferralsRouter.createCaller(
    makeAuthenticatedCtx({ user: uwUser(2, "user", "kc-junior-1") })
  );
  plainCaller = underwritingReferralsRouter.createCaller(
    makeAuthenticatedCtx({ user: uwUser(7, "user", "kc-plain-1") })
  );
  anonCaller = underwritingReferralsRouter.createCaller(makeUnauthenticatedCtx());

  // Default cession-engine behavior: real math, successful transfer.
  calculateMock.mockImplementation(
    (input: { sumInsured?: number; premiumAmount?: number; retentionLimit?: number; treatyId?: number }) => {
      const retention = input.retentionLimit ?? 10_000_000;
      const si = input.sumInsured ?? 0;
      const cessionAmount = Math.max(0, si - retention);
      const ratio = si > 0 ? cessionAmount / si : 0;
      return Promise.resolve({
        cessionAmount,
        cessionPremium: Math.round((input.premiumAmount ?? 0) * ratio * 100) / 100,
        retentionAmount: si - cessionAmount,
        cessionPercentage: Math.round(ratio * 10000) / 100,
      });
    }
  );
  transferMock.mockResolvedValue({ transferred: true, tbTransferId: "tb-ok-1", transferId: "tb-ok-1" });
}, 60_000);

afterAll(async () => {
  pgliteChild?.kill();
});

describe("underwritingReferrals — gates", () => {
  it("rejects anonymous callers (UNAUTHORIZED)", async () => {
    await expect(anonCaller.queue({ status: "all", limit: 10, offset: 0 })).rejects.toThrow(/UNAUTHORIZED|Unauthorized|login/i);
  });

  it("rejects plain users with no underwriter authority (FORBIDDEN)", async () => {
    await expect(plainCaller.queue({ status: "all", limit: 10, offset: 0 })).rejects.toThrow(/FORBIDDEN|underwriter/i);
    await expect(
      plainCaller.decide({ applicationId: 1, decision: "declined", reason: "not acceptable risk at all" })
    ).rejects.toThrow(/FORBIDDEN|underwriter/i);
  });
});

describe("underwritingReferrals — queue", () => {
  it("lists decidable referrals oldest-first with SLA fields, excluding terminal rows", async () => {
    const rows = await adminCaller.queue({ status: "all", limit: 50, offset: 0 });
    const refs = rows.map(r => r.applicationRef);
    expect(refs).toContain("UW-REF-SMALL");
    expect(refs).toContain("UW-REF-CEDE");
    expect(refs).not.toContain("UW-REF-DONE"); // terminal — never resurfaces
    for (const row of rows) {
      expect(row.slaDueAt instanceof Date || typeof row.slaDueAt === "string").toBe(true);
      expect(typeof row.slaBreached).toBe("boolean");
      expect(row.coverageType).toBeTruthy();
    }
  });
});

describe("underwritingReferrals — decision capture", () => {
  it("approves a small motor referral (single stage) and writes back the gate row", async () => {
    const result = await juniorCaller.decide({
      applicationId: 1,
      decision: "approved",
      reason: "Vehicle verified, clean claims history, standard risk",
      finalPremium: 52000,
      loadingPct: 10,
    });
    expect(result.outcome).toBe("approved");

    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    const [app] = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.id, 1)).limit(1);
    expect(app.status).toBe("approved"); // what the W5-A bind gate reads
    expect(Number(app.finalPremium)).toBe(52000);
    expect(app.underwriterId).toBe(2);
    expect(app.reviewedAt).toBeTruthy();

    const { uwReferralDecisions } = await import("../../../drizzle/schema.uw");
    const decisions = await dbRef.select().from(uwReferralDecisions)
      .where(eq(uwReferralDecisions.applicationId, 1));
    expect(decisions).toHaveLength(1);
    expect(decisions[0].stage).toBe("single");
    expect(decisions[0].authorityTier).toBe("junior_underwriter");
    expect(decisions[0].decidedBySub).toBe("kc-junior-1");
    expect(decisions[0].guidelinePackId).not.toBeNull(); // motor pack stamped
  });

  it("refuses approval above the caller's authority band (fail-closed)", async () => {
    await expect(
      juniorCaller.decide({
        applicationId: 2,
        decision: "approved",
        reason: "Attempting to approve above my band",
        finalPremium: 800000,
      })
    ).rejects.toThrow(/AUTHORITY_EXCEEDED/);
    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    const [app] = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.id, 2)).limit(1);
    expect(app.status).toBe("referred"); // undecided = not approved
  });

  it("enforces maker-checker on the chief band with distinct identities", async () => {
    // Maker: first chief approval records, does NOT flip the application.
    const maker = await adminCaller.decide({
      applicationId: 3,
      decision: "approved",
      reason: "High-value motor fleet risk reviewed, acceptable with loading",
      finalPremium: 3100000,
      loadingPct: 20,
    });
    expect(maker.outcome).toBe("maker_recorded");

    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    let [app] = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.id, 3)).limit(1);
    expect(app.status).toBe("referred"); // maker alone never approves

    // SoD: the SAME identity cannot check its own maker decision.
    await expect(
      adminCaller.decide({
        applicationId: 3,
        decision: "approved",
        reason: "Trying to countersign my own maker decision",
        finalPremium: 3100000,
        checkerOfDecisionId: maker.decisionId,
      })
    ).rejects.toThrow(/MAKER_CHECKER_VIOLATION/);

    // A distinct chief countersigns → approved, stage 'checker'.
    const checked = await admin2Caller.decide({
      applicationId: 3,
      decision: "approved",
      reason: "Countersigning after independent review of the fleet schedule",
      finalPremium: 3100000,
      checkerOfDecisionId: maker.decisionId,
    });
    expect(checked.outcome).toBe("approved");
    expect(checked.stage).toBe("checker");
    [app] = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.id, 3)).limit(1);
    expect(app.status).toBe("approved");
    expect(app.underwriterId).toBe(98);
  });

  it("declines with a mandatory reason and records the decision", async () => {
    const result = await juniorCaller.decide({
      applicationId: 2,
      decision: "declined",
      reason: "Proposer has undisclosed claims history — outside appetite",
    });
    expect(result.outcome).toBe("declined");
    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    const [app] = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.id, 2)).limit(1);
    expect(app.status).toBe("declined");
    expect(app.underwriterNotes).toMatch(/undisclosed claims/);
  });

  it("refuses approval violating the LoB guideline pack (micro ₦2M NAICOM cap)", async () => {
    await expect(
      adminCaller.decide({
        applicationId: 4,
        decision: "approved",
        reason: "Attempting to approve micro business above the NAICOM cap",
        finalPremium: 25000,
      })
    ).rejects.toThrow(/GUIDELINE_VIOLATION/);
    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    const [app] = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.id, 4)).limit(1);
    expect(app.status).toBe("referred");
    // The automatable escape: decline is always available.
    const declined = await adminCaller.decide({
      applicationId: 4,
      decision: "declined",
      reason: "Sum insured exceeds the NAICOM ₦2M microinsurance cap",
    });
    expect(declined.outcome).toBe("declined");
  });

  it("refuses to re-decide a terminal application (no regression)", async () => {
    await expect(
      adminCaller.decide({
        applicationId: 6,
        decision: "declined",
        reason: "Trying to reverse an already-approved application",
      })
    ).rejects.toThrow(/CONFLICT|already/i);
  });
});

describe("underwritingReferrals — auto-cession hook", () => {
  it("queues and completes a cession when the approval exceeds treaty retention", async () => {
    const result = await adminCaller.decide({
      applicationId: 5,
      decision: "approved",
      reason: "High-value motor risk approved; treaty retention ₦10M exceeded",
      finalPremium: 420000,
    });
    expect(result.outcome).toBe("approved");
    expect(result.cession?.ceded).toBe(true);
    expect(result.cession?.status).toBe("completed");

    const { uwCessionQueue } = await import("../../../drizzle/schema.uw");
    const { eq } = await import("drizzle-orm");
    const rows = await dbRef.select().from(uwCessionQueue)
      .where(eq(uwCessionQueue.applicationId, 5));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("completed");
    expect(Number(rows[0].cessionAmount)).toBe(10_000_000); // 20M SI − 10M retention
    expect(Number(rows[0].cessionPremium)).toBe(210_000); // 50% of ₦420k
    expect(transferMock).toHaveBeenCalled();
  });

  it("never blocks the approval on a reinsurer outage — queue + fail-loud, retryable", async () => {
    transferMock.mockRejectedValueOnce(new Error("reinsurer gateway timeout"));
    // New referral above retention for the failure path.
    await dbRef.execute(
      (await import("drizzle-orm")).sql`
        INSERT INTO underwriting_applications
          (id, "applicationRef", "customerId", "productId", status, "riskCategory", "sumInsured", "proposedPremium", "decisionAt")
        VALUES (7, 'UW-REF-OUTAGE', 507, 101, 'referred', 'referred', 30000000, 600000, now())`
    );
    const result = await adminCaller.decide({
      applicationId: 7,
      decision: "approved",
      reason: "Approved during reinsurer outage — cession must queue, not block",
      finalPremium: 600000,
    });
    expect(result.outcome).toBe("approved"); // approval NOT blocked
    expect(result.cession?.status).toBe("failed");
    expect(result.cession?.error).toMatch(/timeout/);

    const { uwCessionQueue } = await import("../../../drizzle/schema.uw");
    const { eq } = await import("drizzle-orm");
    let rows = await dbRef.select().from(uwCessionQueue)
      .where(eq(uwCessionQueue.applicationId, 7));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("failed");
    expect(rows[0].lastError).toMatch(/timeout/);

    // Fail-loud: the failure left an audit/event trail.
    const auditRows = await dbRef.execute(
      (await import("drizzle-orm")).sql`
        SELECT action FROM audit_log WHERE resource = 'uw_cession_queue'`
    );
    expect(JSON.stringify(auditRows)).toContain("uw.cession_failed");

    // Reconciliation: boundary recovers → retry completes the queued cession.
    const retry = await adminCaller.retryFailedCessions({ limit: 10 });
    expect(retry.attempted).toBe(1);
    expect(retry.completed).toBe(1);
    rows = await dbRef.select().from(uwCessionQueue)
      .where(eq(uwCessionQueue.applicationId, 7));
    expect(rows[0].status).toBe("completed");
  });
});
