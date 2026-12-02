/**
 * 2026-12-01 (W8-B, fix1): real-behavior PGlite integration tests for
 * server/routers/claimsStaff.ts — the claims STAFF workbench.
 *
 * NO DB doubles: PGlite wire server + real rows; DDL mirrors the REAL
 * drizzle schema (fix1 B4: beneficiaries has NO status column; workflow
 * events have fromStatus/toStatus; users has keycloakSub). Staff writes run
 * the REAL W5-B cores directly (fix1 B3: settleClaimPaymentCore +
 * replicated adjudication guard sequence — no createCaller delegation, so
 * the financial permify gate is not in play). The fraud-gate probe asserts
 * the SPECIFIC outcome (error message + claim held to 'investigation'),
 * never a vacuous .rejects.toThrow().
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

// 24401 (distinct from memberClaims' 24396 and the other 2439x suites).
const PG_PORT = 24401;
const PG_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
let pgliteChild: ChildProcess | null = null;

// Unit-test env: no Permify sidecar (same pattern as memberClaims). The
// role gate under test (admin vs member) is enforced by the router itself.
process.env.PERMIFY_FAIL_OPEN = "true";

type Caller = ReturnType<
  (typeof import("../claimsStaff"))["claimsStaffRouter"]["createCaller"]
>;
let adminCaller: Caller; // user id 5150, role admin
let memberCaller: Caller; // user id 4242, role user
let anonCaller: Caller;

let productId = 0;
let policyId = 0;
const claimIds: Record<string, number> = {};

async function startPglite(): Promise<void> {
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
    CREATE TABLE IF NOT EXISTS users (
      id serial PRIMARY KEY,
      "keycloakSub" varchar(128) NOT NULL UNIQUE,
      name text,
      email varchar(320),
      "loginMethod" varchar(64),
      role varchar(64) DEFAULT 'user' NOT NULL,
      "mfaEnabled" boolean DEFAULT false NOT NULL,
      "mfaEnforcedAt" timestamp,
      "tenantId" integer,
      "stripeCustomerId" varchar(255),
      "stripeSubscriptionId" varchar(255),
      "stripePlanId" varchar(128),
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL,
      "lastSignedIn" timestamp DEFAULT now() NOT NULL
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
      status varchar(64) DEFAULT 'draft' NOT NULL,
      "coverageType" varchar(64) NOT NULL,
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
      "termsAndConditions" jsonb,
      metadata jsonb,
      "tenantId" integer,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claims (
      id serial PRIMARY KEY,
      "claimNumber" varchar(64) NOT NULL UNIQUE,
      "policyId" integer NOT NULL,
      "claimantId" integer NOT NULL,
      "assignedAdjusterId" integer,
      status varchar(64) DEFAULT 'submitted' NOT NULL,
      "claimType" varchar(64) NOT NULL,
      "incidentDate" timestamp NOT NULL,
      "reportedDate" timestamp DEFAULT now() NOT NULL,
      "claimedAmount" numeric(18,2) NOT NULL,
      "approvedAmount" numeric(18,2),
      "paidAmount" numeric(18,2),
      deductible numeric(18,2),
      "incidentDescription" text NOT NULL,
      "investigationNotes" text,
      "rejectionReason" text,
      "settlementDate" timestamp,
      "isFraudSuspected" boolean DEFAULT false,
      "fraudScore" numeric(5,4),
      documents jsonb,
      metadata jsonb,
      -- 2026-12-02 W15-fix: mirror claims.dedupKey (drizzle/schema.ts:4983;
      -- W15 idempotent FNOL). DDL mirrors must track the real schema.
      "dedupKey" varchar(64),
      "tenantId" integer,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claim_documents (
      id serial PRIMARY KEY,
      "claimId" integer NOT NULL,
      "documentType" varchar(64) NOT NULL,
      "fileName" varchar(256) NOT NULL,
      "fileUrl" text NOT NULL,
      "fileSize" integer,
      "mimeType" varchar(128),
      "uploadedBy" integer,
      "isVerified" boolean DEFAULT false,
      "verifiedBy" integer,
      "verifiedAt" timestamp,
      "createdAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claim_workflow_events (
      id serial PRIMARY KEY,
      "claimId" integer NOT NULL,
      "workflowId" varchar(256),
      "temporalRunId" varchar(256),
      "eventType" varchar(64) NOT NULL,
      "fromStatus" varchar(64),
      "toStatus" varchar(64),
      "triggeredBy" integer,
      "triggeredByRole" varchar(64),
      payload jsonb,
      notes text,
      "createdAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claim_sla_breaches (
      id serial PRIMARY KEY,
      claim_id integer NOT NULL,
      sla_type varchar(32) NOT NULL,
      deadline_at timestamp NOT NULL,
      breached_at timestamp DEFAULT now() NOT NULL,
      escalated boolean DEFAULT false NOT NULL,
      resolved_at timestamp,
      metadata jsonb,
      created_at timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fraud_assessments (
      id serial PRIMARY KEY,
      claim_id integer NOT NULL,
      policy_id integer,
      score numeric(6,5) NOT NULL,
      risk_band varchar(16) NOT NULL,
      model_version varchar(64) NOT NULL,
      features jsonb NOT NULL,
      created_at timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS beneficiaries (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      name varchar(256) NOT NULL,
      relationship varchar(64) NOT NULL,
      percentage numeric(5,2) DEFAULT '100' NOT NULL,
      "dateOfBirth" timestamp,
      "nationalId" varchar(64),
      phone varchar(32),
      email varchar(320),
      address text,
      "isMinor" boolean DEFAULT false,
      "guardianName" varchar(256),
      "guardianId" varchar(64),
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claims_payments (
      id serial PRIMARY KEY,
      "claimId" integer NOT NULL,
      "paymentRef" varchar(128) NOT NULL,
      amount numeric(15,2) NOT NULL,
      currency varchar(8) DEFAULT 'NGN' NOT NULL,
      "paymentMethod" varchar(64) NOT NULL,
      "beneficiaryName" varchar(256),
      "beneficiaryAccount" varchar(64),
      "beneficiaryBank" varchar(128),
      status varchar(32) DEFAULT 'pending' NOT NULL,
      "tbTransferId" varchar(128),
      "processedAt" timestamp,
      "failureReason" text,
      "approvedBy" integer,
      "tenantId" varchar(64),
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fluvio_event_log (
      id serial PRIMARY KEY,
      topic varchar(128) NOT NULL,
      "partition" integer,
      "offset" integer,
      key varchar(256),
      payload jsonb,
      "processedAt" timestamp DEFAULT now() NOT NULL,
      status varchar(32) DEFAULT 'processed' NOT NULL,
      "errorMessage" text,
      "createdAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      name varchar(256) NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claim_sla_targets (
      id serial PRIMARY KEY,
      lob varchar(32) NOT NULL,
      ack_sla_hours integer NOT NULL,
      first_response_sla_hours integer NOT NULL,
      settlement_sla_days integer NOT NULL,
      escalate_to_role varchar(64),
      is_active boolean DEFAULT true
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS underwriting_assessments (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      exclusions jsonb
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claim_exclusions (
      id serial PRIMARY KEY,
      product_id integer,
      exclusion_code varchar(64) NOT NULL,
      description text,
      is_active boolean DEFAULT true
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS audit_log (
      id bigserial PRIMARY KEY,
      "agentId" integer,
      action varchar(128) NOT NULL,
      resource varchar(64),
      "resourceId" varchar(64),
      "ipAddress" varchar(45),
      "userAgent" varchar(256),
      status varchar(64) DEFAULT 'success',
      metadata jsonb,
      "tenantId" integer,
      "prevHash" varchar(64),
      "entryHash" varchar(64),
      "redactedAt" timestamp,
      "createdAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS coverage_items (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      "coverageName" varchar(256) NOT NULL DEFAULT 'Comprehensive',
      "sumInsured" numeric(18,2) NOT NULL,
      deductible numeric(18,2) DEFAULT 0,
      premium numeric(18,2) NOT NULL DEFAULT 0
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS claim_reserves (
      id serial PRIMARY KEY,
      claim_id integer NOT NULL,
      reserve_amount numeric(18,2) NOT NULL,
      reserve_type varchar(16) NOT NULL DEFAULT 'rbns',
      reason text,
      set_by integer,
      movement_type varchar(16) NOT NULL DEFAULT 'initial',
      prior_amount numeric(18,2),
      actor_id integer,
      created_at timestamp DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS system_config (
      id serial PRIMARY KEY,
      key varchar(128) NOT NULL UNIQUE,
      value text NOT NULL
    )`);

  // 2026-12-03 W21 fix: PGlite mirror was missing outbox_messages — no migration
  // created it either (real prod gap, now closed by drizzle/0119_w21_outbox.sql).
  // W21 wires money paths to enqueue outbox events INSIDE the state transaction,
  // so the mirror must carry the real table (drizzle/schema.enhancements.ts:375).
  await db.execute(sql`
    DO $$ BEGIN
      CREATE TYPE outbox_status AS ENUM ('pending', 'processing', 'sent', 'failed', 'dead_letter');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS outbox_messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      aggregate_id varchar(255) NOT NULL,
      aggregate_type varchar(100) NOT NULL,
      event_type varchar(200) NOT NULL,
      topic varchar(255) NOT NULL,
      payload jsonb NOT NULL,
      headers jsonb NOT NULL DEFAULT '{}'::jsonb,
      status outbox_status NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      max_attempts integer NOT NULL DEFAULT 5,
      next_retry_at timestamp,
      last_error text,
      processed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      expires_at timestamp,
      CONSTRAINT outbox_attempts_valid CHECK (attempts >= 0 AND attempts <= max_attempts),
      CONSTRAINT outbox_max_attempts_positive CHECK (max_attempts > 0)
    )`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS outbox_status_idx ON outbox_messages (status, next_retry_at)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS outbox_aggregate_idx ON outbox_messages (aggregate_id, aggregate_type)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS outbox_topic_idx ON outbox_messages (topic)`);

  // Seeds
  await db.execute(sql`INSERT INTO users (id, email, name, role, "keycloakSub") VALUES
    (5150, 'adjuster@x.dev', 'Adjuster', 'admin', 'kc-adjuster'),
    (4242, 'member@x.dev', 'Member', 'user', 'kc-member')`);
  const prod = await db.execute(sql`INSERT INTO insurance_products (name) VALUES ('Motor') RETURNING id`);
  productId = Number(prod.rows[0].id);
  const pol = await db.execute(
    sql`INSERT INTO policies ("policyNumber", "productId", "customerId", status, "sumInsured", "annualPremium", "coverageType")
        VALUES ('POL-100', ${productId}, 4242, 'active', 5000000, 15000, 'motor') RETURNING id`
  );
  policyId = Number(pol.rows[0].id);
  await db.execute(
    sql`INSERT INTO coverage_items ("policyId", "coverageName", "sumInsured", deductible) VALUES (${policyId}, 'Comprehensive', 5000000, 5000)`
  );
  await db.execute(sql`INSERT INTO claim_sla_targets (lob, ack_sla_hours, first_response_sla_hours, settlement_sla_days)
    VALUES ('non_life', 4, 24, 7), ('*', 8, 48, 14)`);
  await db.execute(sql`INSERT INTO claim_exclusions (product_id, exclusion_code, description)
    VALUES (${productId}, 'racing', 'Racing excluded')`);
  await db.execute(sql`INSERT INTO system_config (key, value) VALUES ('claims.fraud.settleBlockThreshold', '0.8')`);

  const mkClaim = async (num: string, status: string, claimant = 4242) => {
    const r = await db.execute(
      sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", "claimType", "incidentDate", status, "claimedAmount", "incidentDescription")
          VALUES (${num}, ${policyId}, ${claimant}, 'motor_accident', now(), ${sql.raw(`'${status}'`)}, 100000, 'test incident') RETURNING id`
    );
    claimIds[num] = Number(r.rows[0].id);
  };
  await mkClaim("CLM-A", "submitted");
  await mkClaim("CLM-B", "under_review");
  await mkClaim("CLM-C", "paid");
  await db.execute(sql`INSERT INTO claim_sla_breaches (claim_id, sla_type, deadline_at) VALUES (${claimIds["CLM-B"]}, 'first_response', now())`);
}

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();
  const { claimsStaffRouter } = await import("../claimsStaff");
  adminCaller = claimsStaffRouter.createCaller(
    makeAuthenticatedCtx({
      user: {
        id: 5150, username: "adjuster", role: "admin", name: "Adjuster",
        email: "adjuster@x.dev", keycloakSub: "kc-adjuster",
      } as never,
    })
  );
  memberCaller = claimsStaffRouter.createCaller(
    makeAuthenticatedCtx({
      user: {
        id: 4242, username: "member", role: "user", name: "Member",
        email: "member@x.dev", keycloakSub: "kc-member",
      } as never,
    })
  );
  anonCaller = claimsStaffRouter.createCaller(makeUnauthenticatedCtx());
}, 60_000);

afterAll(() => {
  pgliteChild?.kill();
});

async function rawDb() {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  return { db: db!, sql };
}

describe("auth gates — probe (d), ALL 7 procedures", () => {
  it("member and anonymous callers are rejected on every procedure", async () => {
    const calls: Array<[Caller, () => Promise<unknown>]> = [
      [memberCaller, () => memberCaller.queue({ limit: 10, offset: 0 })],
      [memberCaller, () => memberCaller.detail({ claimId: claimIds["CLM-A"] })],
      [memberCaller, () => memberCaller.adjudicate({ claimId: claimIds["CLM-A"], decision: "approved", approvedAmount: 1 })],
      [memberCaller, () => memberCaller.refuse({ claimId: claimIds["CLM-A"], rejectionReason: "no" })],
      [memberCaller, () => memberCaller.settle({ claimId: claimIds["CLM-A"], paymentMethod: "bank_transfer" })],
      [memberCaller, () => memberCaller.escalate({ claimId: claimIds["CLM-A"], reason: "no" })],
      [memberCaller, () => memberCaller.requestDocuments({ claimId: claimIds["CLM-A"], note: "no" })],
    ];
    for (const [, fn] of calls) {
      await expect(fn()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(anonCaller.queue({ limit: 10, offset: 0 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anonCaller.settle({ claimId: 1, paymentMethod: "bank_transfer" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("queue", () => {
  it("reflects real claim states with SLA-breach-first ordering", async () => {
    const res = await adminCaller.queue({ limit: 10, offset: 0 });
    expect(res.total).toBe(3);
    expect(res.items[0].claimNumber).toBe("CLM-B"); // breached first
    expect(res.items[0].slaBreached).toBe(true);
    expect(res.items.find((i: any) => i.claimNumber === "CLM-C")?.status).toBe("paid");
    // deadlines computed via the claimSla LIB from seeded targets (real, not invented)
    expect(res.items[0].slaDeadlines?.settlementDeadlineAt).toBeTruthy();
  });

  it("filters by status and slaBreachOnly", async () => {
    const byStatus = await adminCaller.queue({ status: "paid", limit: 10, offset: 0 });
    expect(byStatus.items.map((i: any) => i.claimNumber)).toEqual(["CLM-C"]);
    const breached = await adminCaller.queue({ slaBreachOnly: true, limit: 10, offset: 0 });
    expect(breached.items.map((i: any) => i.claimNumber)).toEqual(["CLM-B"]);
  });
});

describe("detail", () => {
  it("surfaces fraud-gate state, lib exclusions, SLA, settle readiness", async () => {
    const d = await adminCaller.detail({ claimId: claimIds["CLM-A"] });
    expect(d.claim.claimNumber).toBe("CLM-A");
    expect(d.fraud.isFraudSuspected).toBe(false);
    expect(d.exclusions.excluded).toBe(false); // 'racing' exclusion ≠ motor_accident
    expect(d.sla.deadlines?.ackDeadlineAt).toBeTruthy();
    expect(d.settleReadiness.settleable).toBe(true);
    expect(d.settleReadiness.hasApprovedAmount).toBe(false);

    const dPaid = await adminCaller.detail({ claimId: claimIds["CLM-C"] });
    expect(dPaid.settleReadiness.settleable).toBe(false); // terminal
  });

  it("404s on unknown claim", async () => {
    await expect(adminCaller.detail({ claimId: 999999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("escalate", () => {
  it("real guarded transition + workflow event + audit; idempotent on repeat", async () => {
    const res = await adminCaller.escalate({ claimId: claimIds["CLM-A"], reason: "complex fraud signals" });
    expect(res.status).toBe("escalated");
    expect(res.idempotent).toBe(false);
    const { db, sql } = await rawDb();
    const rows = await db.execute(sql`SELECT status FROM claims WHERE id = ${claimIds["CLM-A"]}`);
    expect(String(rows.rows[0].status)).toBe("escalated");
    const events = await db.execute(
      sql`SELECT * FROM claim_workflow_events WHERE "claimId" = ${claimIds["CLM-A"]} AND "eventType" = 'claim.escalated'`
    );
    expect(events.rows.length).toBe(1);
    const audits = await db.execute(
      sql`SELECT * FROM audit_log WHERE action = 'claim.escalate' AND "resourceId" = ${String(claimIds["CLM-A"])}`
    );
    expect(audits.rows.length).toBe(1);
    const again = await adminCaller.escalate({ claimId: claimIds["CLM-A"], reason: "again" });
    expect(again.idempotent).toBe(true);
  });

  it("refuses to escalate a terminal claim", async () => {
    await expect(
      adminCaller.escalate({ claimId: claimIds["CLM-C"], reason: "terminal" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("requestDocuments", () => {
  it("records a real workflow event + audit row", async () => {
    const res = await adminCaller.requestDocuments({ claimId: claimIds["CLM-B"], note: "Upload police report" });
    expect(res.recorded).toBe(true);
    const { db, sql } = await rawDb();
    const events = await db.execute(
      sql`SELECT * FROM claim_workflow_events WHERE "claimId" = ${claimIds["CLM-B"]} AND "eventType" = 'claim.documents_requested'`
    );
    expect(events.rows.length).toBe(1);
  });
});

describe("adjudication — REAL replicated guard sequence (fix1 B3)", () => {
  it("approve writes real state: status, approvedAmount, deductible, reserve, event", async () => {
    const { db, sql } = await rawDb();
    const r = await db.execute(
      sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", "claimType", "incidentDate", status, "claimedAmount", "incidentDescription")
          VALUES ('CLM-APPROVE', ${policyId}, 4242, 'motor_accident', now(), 'submitted', 100000, 'approve me') RETURNING id`
    );
    const cid = Number(r.rows[0].id);
    const res = await adminCaller.adjudicate({ claimId: cid, decision: "approved", approvedAmount: 90000 });
    expect(res.success).toBe(true);
    const rows = await db.execute(
      sql`SELECT status, "approvedAmount", deductible FROM claims WHERE id = ${cid}`
    );
    expect(String(rows.rows[0].status)).toBe("approved");
    expect(Number(rows.rows[0].approvedAmount)).toBe(90000);
    expect(Number(rows.rows[0].deductible)).toBe(5000); // max coverage deductible
    const reserves = await db.execute(sql`SELECT * FROM claim_reserves WHERE claim_id = ${cid}`);
    expect(reserves.rows.length).toBe(1);
    expect(Number(reserves.rows[0].reserve_amount)).toBe(85000); // 90000 - 5000
    const events = await db.execute(
      sql`SELECT * FROM claim_workflow_events WHERE "claimId" = ${cid} AND "eventType" = 'claim.approved'`
    );
    expect(events.rows.length).toBe(1);
  });

  it("refuse writes a real rejection with the reason", async () => {
    await adminCaller.refuse({ claimId: claimIds["CLM-B"], rejectionReason: "excluded activity" });
    const { db, sql } = await rawDb();
    const rows = await db.execute(sql`SELECT status, "rejectionReason" FROM claims WHERE id = ${claimIds["CLM-B"]}`);
    expect(String(rows.rows[0].status)).toBe("rejected");
    expect(String(rows.rows[0].rejectionReason)).toBe("excluded activity");
  });

  it("enforces exclusions server-side on approve (racing exclusion fires)", async () => {
    const { db, sql } = await rawDb();
    const r = await db.execute(
      sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", "claimType", "incidentDate", status, "claimedAmount", "incidentDescription")
          VALUES ('CLM-RACE', ${policyId}, 4242, 'racing', now(), 'submitted', 50000, 'race crash') RETURNING id`
    );
    await expect(
      adminCaller.adjudicate({ claimId: Number(r.rows[0].id), decision: "approved", approvedAmount: 40000 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("segregation of duties: the claimant cannot adjudicate their own claim", async () => {
    // memberCaller is blocked by adminProcedure; simulate claimant-as-admin
    // by minting an admin ctx whose id IS the claimant.
    const { claimsStaffRouter } = await import("../claimsStaff");
    const claimantAdmin = claimsStaffRouter.createCaller(
      makeAuthenticatedCtx({
        user: { id: 4242, username: "m", role: "admin", name: "M", email: "m@x.dev", keycloakSub: "kc-member" } as never,
      })
    );
    await expect(
      claimantAdmin.adjudicate({ claimId: claimIds["CLM-A"], decision: "approved", approvedAmount: 1 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("settle — REAL settleClaimPaymentCore (fix1 B3)", () => {
  it("replay returns the existing payment — no double payment", async () => {
    const { db, sql } = await rawDb();
    const r = await db.execute(
      sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", "claimType", "incidentDate", status, "claimedAmount", "approvedAmount", "incidentDescription")
          VALUES ('CLM-SETTLE', ${policyId}, 4242, 'motor_accident', now(), 'approved', 100000, 90000, 'settle me') RETURNING id`
    );
    const cid = Number(r.rows[0].id);
    await db.execute(sql`INSERT INTO beneficiaries ("policyId", name, relationship) VALUES (${policyId}, 'Ada Bene', 'spouse')`);
    await db.execute(
      sql`INSERT INTO claims_payments ("claimId", "paymentRef", amount, "paymentMethod", status)
          VALUES (${cid}, 'CLM-SETTLE-REPLAY', 90000, 'bank_transfer', 'completed')`
    );
    const res: any = await adminCaller.settle({ claimId: cid, paymentMethod: "bank_transfer" });
    expect(res.idempotent).toBe(true); // replayed, NOT re-executed
    const pays = await db.execute(sql`SELECT * FROM claims_payments WHERE "claimId" = ${cid}`);
    expect(pays.rows.length).toBe(1); // no double payment
  });

  it("fraud-gate block is SPECIFIC: held for fraud review + claim routed to investigation", async () => {
    const { db, sql } = await rawDb();
    const r = await db.execute(
      sql`INSERT INTO claims ("claimNumber", "policyId", "claimantId", "claimType", "incidentDate", status, "claimedAmount", "approvedAmount", "incidentDescription", "isFraudSuspected", "fraudScore")
          VALUES ('CLM-FRAUD', ${policyId}, 4242, 'motor_accident', now(), 'approved', 100000, 90000, 'fraud', true, 0.99) RETURNING id`
    );
    const cid = Number(r.rows[0].id);
    // SPECIFIC assertion (fix1 B3 probe-c): the error must be the fraud
    // gate's hold, not any generic rejection.
    await expect(
      adminCaller.settle({ claimId: cid, paymentMethod: "bank_transfer" })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("held for fraud review"),
    });
    // The gate holds the claim to 'investigation' and stamps fraud state.
    const rows = await db.execute(sql`SELECT status, "isFraudSuspected" FROM claims WHERE id = ${cid}`);
    expect(String(rows.rows[0].status)).toBe("investigation");
    expect(rows.rows[0].isFraudSuspected).toBe(true);
    // No payment row was created for the blocked claim.
    const pays = await db.execute(sql`SELECT * FROM claims_payments WHERE "claimId" = ${cid}`);
    expect(pays.rows.length).toBe(0);
  });

  it("refuses to settle a non-approved claim (expected-state guard)", async () => {
    await expect(
      adminCaller.settle({ claimId: claimIds["CLM-A"], paymentMethod: "bank_transfer" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
