/**
 * 2026-12-01 (W8-B): real-behavior PGlite integration tests for
 * server/routers/ussdChannel.ts — the USSD channel boundary.
 *
 * Covers: serviceAuth gate (fail-closed), phone→member resolution,
 * ownership proof, REAL FNOL filing via the one real claims surface with
 * session-keyed idempotency (retry = same claim, no duplicate), KYC status
 * honesty, premium initiation fail-closed behavior without a due premium.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

const PG_PORT = 24402;
const PG_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
let pgliteChild: ChildProcess | null = null;

process.env.PERMIFY_FAIL_OPEN = "true";

type Caller = ReturnType<
  (typeof import("../ussdChannel"))["ussdChannelRouter"]["createCaller"]
>;
let serviceCaller: Caller; // ctx.serviceAuth === true (the Go gateway)
let webCaller: Caller; // regular member session — must be REJECTED
let anonCaller: Caller;

let policyId = 0;
const USER_ID = 4242;
const CUSTOMER_ID = 777;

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
    CREATE TABLE IF NOT EXISTS customers (
      id serial PRIMARY KEY,
      "externalId" varchar(128) UNIQUE,
      "firstName" varchar(64) NOT NULL,
      "lastName" varchar(64) NOT NULL,
      email varchar(320),
      phone varchar(20) NOT NULL UNIQUE,
      bvn text,
      nin text,
      bvn_hash varchar(64),
      nin_hash varchar(64),
      "dateOfBirth" text,
      address text,
      status varchar(64) DEFAULT 'pending_kyc' NOT NULL,
      "kycLevel" integer DEFAULT 0 NOT NULL,
      "walletBalance" numeric(15,2) DEFAULT '0.00' NOT NULL,
      "dailyLimit" numeric(15,2) DEFAULT '50000.00' NOT NULL,
      "monthlyLimit" numeric(15,2) DEFAULT '300000.00' NOT NULL,
      "preferredAgentId" integer,
      "keycloakSub" varchar(128) UNIQUE,
      "passwordHash" varchar(256),
      "refreshToken" text,
      "lastLoginAt" timestamp,
      "deletedAt" timestamp,
      "tenantId" integer,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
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
    CREATE TABLE IF NOT EXISTS kyc_sessions (
      id serial PRIMARY KEY,
      "agentId" integer,
      "customerId" integer,
      "sessionRef" varchar(64) NOT NULL UNIQUE,
      type varchar(32) DEFAULT 'agent_onboarding' NOT NULL,
      status varchar(32) DEFAULT 'pending' NOT NULL,
      bvn text,
      nin text,
      "selfieUrl" text,
      "idDocUrl" text,
      "idDocType" varchar(32),
      "idDocNumber" varchar(64),
      "livenessScore" numeric(5,2),
      "livenessPassed" boolean,
      "matchScore" numeric(5,2),
      "livenessMethod" varchar(64),
      "livenessChallenge" varchar(128),
      "livenessRaw" jsonb,
      "ocrRaw" jsonb,
      "docType" varchar(32),
      "docExtractedName" varchar(256),
      "docExtractedDob" varchar(32),
      "docExtractedIdNumber" varchar(64),
      "docConfidence" numeric(5,4),
      "docFraudIndicators" jsonb,
      "complianceRecordId" varchar(64),
      "rejectionReason" text,
      "reviewedBy" varchar(64),
      "reviewNote" text,
      "reviewedAt" timestamp,
      "expiresAt" timestamp,
      "deletedAt" timestamp,
      "tenantId" integer,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS premiums (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      "customerId" integer,
      "agentId" integer,
      "premiumRef" varchar(128) NOT NULL,
      amount numeric(15,2) NOT NULL,
      currency varchar(8) DEFAULT 'NGN' NOT NULL,
      "dueDate" timestamp NOT NULL,
      "paidDate" timestamp,
      status varchar(32) DEFAULT 'due' NOT NULL,
      "paymentMethod" varchar(64),
      "paymentRef" varchar(128),
      "tbTransferId" varchar(128),
      "gracePeriodDays" integer DEFAULT 30,
      "tenantId" varchar(64),
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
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
    CREATE TABLE IF NOT EXISTS claim_document_hashes (
      id serial PRIMARY KEY,
      "claimId" integer NOT NULL,
      "docHash" varchar(64) NOT NULL,
      "createdAt" timestamp DEFAULT now() NOT NULL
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
    CREATE TABLE IF NOT EXISTS policy_lifecycle_states (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL UNIQUE,
      "gracePeriodDays" integer DEFAULT 0,
      "lapsedAt" timestamp,
      "expiredAt" timestamp,
      "reinstatedAt" timestamp,
      "waitingPeriodResetAt" timestamp,
      "arrearsAmount" numeric(15,2) DEFAULT 0,
      "lastSweptAt" timestamp,
      "createdAt" timestamp DEFAULT now(),
      "updatedAt" timestamp DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS policy_renewals (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      "productCode" varchar(32) NOT NULL UNIQUE,
      name varchar(256) NOT NULL,
      description text,
      "coverageType" varchar(64) NOT NULL,
      "minPremium" numeric,
      "maxCoverageAmount" numeric,
      "minAge" integer,
      "maxAge" integer,
      "waitingPeriodDays" integer DEFAULT 0,
      "policyTermMonths" integer DEFAULT 12,
      "isActive" boolean DEFAULT true NOT NULL,
      "regulatoryApprovalRef" varchar(128),
      "naicomProductCode" varchar(64),
      "tenantId" integer,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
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

  await db.execute(sql`INSERT INTO users (id, email, name, role, "keycloakSub") VALUES (${USER_ID}, 'member@x.dev', 'Member', 'user', 'kc-member')`);
  await db.execute(sql`INSERT INTO customers (id, "firstName", "lastName", phone, "keycloakSub")
    VALUES (${CUSTOMER_ID}, 'Ada', 'Lovelace', '+2348012345678', ${String(USER_ID)})`);
  const prod = await db.execute(sql`INSERT INTO insurance_products (name, "productCode", "coverageType") VALUES ('Motor', 'MTR', 'motor') RETURNING id`);
  const productId = Number(prod.rows[0].id);
  const pol = await db.execute(
    sql`INSERT INTO policies ("policyNumber", "productId", "customerId", status, "sumInsured", "annualPremium", "coverageType", "startDate", "endDate")
        VALUES ('POL-100', ${productId}, ${USER_ID}, 'active', 5000000, 15000, 'motor', now() - interval '30 days', now() + interval '335 days') RETURNING id`
  );
  policyId = Number(pol.rows[0].id);
}

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();
  const { ussdChannelRouter } = await import("../ussdChannel");
  serviceCaller = ussdChannelRouter.createCaller(
    makeAuthenticatedCtx({ serviceAuth: true } as never)
  );
  webCaller = ussdChannelRouter.createCaller(
    makeAuthenticatedCtx({
      user: { id: USER_ID, username: "member", role: "user", name: "Member", email: "member@x.dev" } as never,
    })
  );
  anonCaller = ussdChannelRouter.createCaller(makeUnauthenticatedCtx());
}, 60_000);

afterAll(() => {
  pgliteChild?.kill();
});

describe("channel auth gate (fail-closed)", () => {
  it("rejects non-service callers", async () => {
    await expect(
      webCaller.policyStatus({ phoneNumber: "+2348012345678", policyNumber: "POL-100" })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      anonCaller.policyStatus({ phoneNumber: "+2348012345678", policyNumber: "POL-100" })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("policyStatus", () => {
  it("returns real policy status for the verified phone", async () => {
    const res = await serviceCaller.policyStatus({ phoneNumber: "+2348012345678", policyNumber: "POL-100" });
    expect(res.status).toBe("active");
    expect(res.policyNumber).toBe("POL-100");
  });

  it("normalizes Nigerian phone formats (0801… ≡ +234801…)", async () => {
    const res = await serviceCaller.policyStatus({ phoneNumber: "08012345678", policyNumber: "POL-100" });
    expect(res.status).toBe("active");
  });

  it("NOT_FOUND for unregistered phone and for foreign policy (non-enumerating)", async () => {
    await expect(
      serviceCaller.policyStatus({ phoneNumber: "+2348099999999", policyNumber: "POL-100" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      serviceCaller.policyStatus({ phoneNumber: "+2348012345678", policyNumber: "POL-FOREIGN" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("kycStatus", () => {
  it("honest 'none' when no session exists; real status when seeded", async () => {
    const none = await serviceCaller.kycStatus({ phoneNumber: "+2348012345678" });
    expect(none.status).toBe("none");
    const { getDb } = await import("../../db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    await db.execute(sql`INSERT INTO kyc_sessions ("customerId", "sessionRef", status) VALUES (${CUSTOMER_ID}, 'kyc-1', 'verified')`);
    const res = await serviceCaller.kycStatus({ phoneNumber: "+2348012345678" });
    expect(res.status).toBe("verified");
  });
});

describe("payPremium", () => {
  it("fails closed when no due premium exists (never invents a payment)", async () => {
    await expect(
      serviceCaller.payPremium({
        phoneNumber: "+2348012345678",
        policyNumber: "POL-100",
        idempotencyKey: "ussd-sess-1",
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("fileClaimFnol — REAL claims surface + session idempotency", () => {
  it("files a real claim; retry with same sessionId returns the SAME claim (no duplicate)", async () => {
    const input = {
      phoneNumber: "+2348012345678",
      policyNumber: "POL-100",
      claimType: "Motor Accident",
      claimedAmount: 250000,
      incidentDescription: "Rear-end collision at Oshodi",
      sessionId: "telco-sess-001",
    };
    const first = await serviceCaller.fileClaimFnol(input);
    expect(first.claimNumber).toBeTruthy();
    expect(first.idempotent).toBe(false);

    const { getDb } = await import("../../db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    const rows = await db.execute(sql`SELECT * FROM claims WHERE "claimNumber" = ${first.claimNumber}`);
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0].claimType ?? rows.rows[0]["claimType"]).toBeDefined();

    // Telco retry of the same session: SAME claim, still exactly one row.
    const retry = await serviceCaller.fileClaimFnol(input);
    expect(retry.claimNumber).toBe(first.claimNumber);
    expect(retry.idempotent).toBe(true);
    const all = await db.execute(sql`SELECT * FROM claims WHERE "policyId" = ${policyId}`);
    expect(all.rows.length).toBe(1);
  });

  it("rejects amounts above the sum insured (real surface validation)", async () => {
    await expect(
      serviceCaller.fileClaimFnol({
        phoneNumber: "+2348012345678",
        policyNumber: "POL-100",
        claimType: "Motor Accident",
        claimedAmount: 99999999,
        incidentDescription: "Total loss",
        sessionId: "telco-sess-002",
      })
    ).rejects.toThrow();
  });
});
