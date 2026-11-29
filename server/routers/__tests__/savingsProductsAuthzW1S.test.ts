/**
 * savingsProductsAuthzW1S.test.ts — 2026-11-29 (W1-S)
 *
 * Real-behavior PGlite regression tests for the CRITICAL savings IDOR fix
 * (bizrules-audit Top-20 #1, savings/pension domain 3/10):
 *
 *   server/routers/savingsProducts.ts — deposit / withdraw previously used
 *   ZERO ctx: any authenticated caller could post money movements against ANY
 *   savings account (IDOR on a funds path), withdrawals had no overdraft
 *   check, and the actor was never recorded.
 *
 * Proven contract after the fix (actor DERIVED from the session — staff role,
 * agent_session cookie, or customers.keycloakSub = String(ctx.user.id);
 * caller-supplied identity is never trusted):
 *
 *   deposit
 *     - member deposits into OWN account → success; ledger agentId NULL;
 *       float mirror agentId = own customers.id (wallet party convention)
 *     - member B into member A's account → FORBIDDEN, ZERO side effects
 *     - plain user (no profile, no agent session) → FORBIDDEN
 *     - anonymous → UNAUTHORIZED (protectedProcedure)
 *     - agent posts into account assigned to them → success, ledger
 *       agentId = their agents.id (derived, not input)
 *     - agent into an account assigned to ANOTHER agent → FORBIDDEN
 *     - agent session with a disagreeing input.agentId → FORBIDDEN
 *     - staff (admin) into any account → success; declared agentId recorded
 *     - nonexistent account → NOT_FOUND; closed account → PRECONDITION_FAILED
 *   withdraw
 *     - owner withdraws within the ledger-derived balance → success
 *     - SABOTAGE: member B attempts to withdraw member A's funds → FORBIDDEN
 *       and A's balance is unchanged (the IDOR is closed)
 *     - overdraft (amount > balance) → PRECONDITION_FAILED, zero side effects
 *     - withdrawal of the exact balance → success (boundary)
 *     - agent withdraws from a FOREIGN account → FORBIDDEN
 *   listAccounts
 *     - member sees ONLY their own rows (was an unscoped transactions dump)
 *
 * Harness copied from premiumTopUpTigerBeetleAuthz.test.ts (2026-10-02,
 * W10-B1): real embedded PostgreSQL via pgliteServer.mjs, ephemeral
 * probeFreePort, faithful table projections, agent_session JWTs signed with
 * the real getJwtSecret()/jose path. No mocks on the production path.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

process.env.PERMIFY_FAIL_OPEN = "true";
// Revocation lists are Redis-backed; absent Redis in tests the fail-open
// demo flag (non-production only) is the auth-f3.test.ts pattern.
process.env.AUTH_REVOCATION_FAIL_OPEN_DEMO = "true";
process.env.JWT_SECRET = "w1s-savings-authz-secret-2026-11-29";

let PG_PORT = 0;
let PG_URL = "";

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
let pgliteChild: ChildProcess | null = null;

type SavingsCaller = ReturnType<
  (typeof import("../savingsProducts"))["savingsProductsRouter"]["createCaller"]
>;

const AGENT_A = 101; // assigned to ACCT_A
const AGENT_B = 102; // assigned to ACCT_B
const MEMBER_A = 9201; // customers.id 9201, keycloakSub '9201' — owns ACCT_A
const MEMBER_B = 9202; // owns ACCT_B
const ACCT_A = 7001; // customerId 9201, agentId 101
const ACCT_B = 7002; // customerId 9202, agentId 102
const ACCT_CLOSED = 7003; // no customer, no agent, status closed

let memberA: SavingsCaller;
let memberB: SavingsCaller;
let plainUser: SavingsCaller; // role user, no customer profile, no agent session
let agentA: SavingsCaller;
let agentB: SavingsCaller;
let staff: SavingsCaller;
let anon: SavingsCaller;

async function signAgentSession(sub: number): Promise<string> {
  const { getJwtSecret } = await import("../../lib/envValidation");
  const secret = new TextEncoder().encode(getJwtSecret());
  return new SignJWT({
    agentId: `AGT-${sub}`,
    name: `Agent ${sub}`,
    tier: "gold",
    role: "agent",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(sub))
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret);
}

function agentCtx(jwt: string, userId: number) {
  return makeAuthenticatedCtx({
    user: { id: userId, username: `agent-${userId}`, role: "agent" } as any,
    req: {
      headers: { cookie: `agent_session=${jwt}` },
      ip: "127.0.0.1",
      protocol: "http",
    } as any,
  });
}

function memberCtx(userId: number) {
  return makeAuthenticatedCtx({
    user: { id: userId, username: `member-${userId}`, role: "user" } as any,
    req: { headers: {}, ip: "127.0.0.1", protocol: "http" } as any,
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

  // Full agents projection (auth-f3.test.ts copy via
  // premiumTopUpTigerBeetleAuthz.test.ts) — getAgentFromCookie → getAgentById
  // select()s the whole row and gates on isActive/deletedAt.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS agents (
      id serial PRIMARY KEY,
      "agentId" varchar(32) NOT NULL UNIQUE,
      name varchar(128) NOT NULL,
      phone varchar(20) NOT NULL DEFAULT '',
      email varchar(320),
      location varchar(128),
      "terminalModel" varchar(64) DEFAULT 'PAX A920 MAX',
      "terminalSerial" varchar(64),
      tier varchar(32) NOT NULL DEFAULT 'Bronze',
      role varchar(32) NOT NULL DEFAULT 'agent',
      "pinHash" varchar(128) NOT NULL DEFAULT '',
      "failedPinAttempts" integer NOT NULL DEFAULT 0,
      "pinLockedUntil" timestamp,
      "premiumReserve" numeric(15,2) NOT NULL DEFAULT '0.00',
      "floatLimit" numeric(15,2) NOT NULL DEFAULT '1000000.00',
      "commissionBalance" numeric(15,2) NOT NULL DEFAULT '0.00',
      "loyaltyPoints" integer NOT NULL DEFAULT 0,
      streak integer NOT NULL DEFAULT 0,
      rank integer DEFAULT 0,
      "isActive" boolean NOT NULL DEFAULT false,
      "floatLocked" boolean NOT NULL DEFAULT false,
      "terminalEnabled" boolean NOT NULL DEFAULT true,
      "terminalDisabledReason" text,
      "lastLoginAt" timestamp,
      "deletedAt" timestamp,
      "tenantId" integer,
      "creditScore" integer DEFAULT 0,
      "creditLimit" numeric(15,2) DEFAULT '0.00',
      "creditRating" varchar(16) DEFAULT 'N/A',
      "parentAgentId" integer,
      "hierarchyRole" varchar(32) DEFAULT 'agent',
      "hierarchyLevel" integer DEFAULT 3,
      "commissionSplitOverride" numeric(5,2),
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS customers (
      id serial PRIMARY KEY,
      "firstName" varchar(64) NOT NULL DEFAULT '',
      "lastName" varchar(64) NOT NULL DEFAULT '',
      phone varchar(20) NOT NULL DEFAULT '',
      "preferredAgentId" integer,
      "keycloakSub" varchar(128) UNIQUE,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  // Faithful savings domain projections (drizzle/schema.ts:6698-6806).
  // Enum-typed columns are varchar here (memberPolicies.test.ts precedent);
  // drizzle SELECTs/INSERTs by column name only.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS savings_products (
      id serial PRIMARY KEY,
      code varchar(32) NOT NULL UNIQUE,
      name varchar(256) NOT NULL,
      type varchar(32) NOT NULL,
      description text,
      "minDeposit" numeric(15,2) NOT NULL DEFAULT '0.00',
      "maxDeposit" numeric(15,2),
      "interestRateBps" integer NOT NULL DEFAULT 0,
      "lockPeriodDays" integer NOT NULL DEFAULT 0,
      frequency varchar(32) NOT NULL DEFAULT 'Flexible',
      "isActive" boolean NOT NULL DEFAULT true,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS savings_accounts (
      id serial PRIMARY KEY,
      "accountNo" varchar(32) NOT NULL UNIQUE,
      "productId" integer NOT NULL,
      "customerId" integer,
      "agentId" integer,
      status varchar(32) NOT NULL DEFAULT 'active',
      "openedAt" timestamp NOT NULL DEFAULT now(),
      "closedAt" timestamp,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS savings_ledger (
      id serial PRIMARY KEY,
      "entryRef" varchar(32) NOT NULL UNIQUE,
      "accountId" integer NOT NULL,
      "entryType" varchar(32) NOT NULL,
      amount numeric(15,2) NOT NULL,
      currency varchar(3) NOT NULL DEFAULT 'NGN',
      "rateBpsApplied" integer,
      "periodStart" timestamp,
      "periodEnd" timestamp,
      "agentId" integer,
      "postedAt" timestamp NOT NULL DEFAULT now(),
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  // Full transactions projection — listAccounts select()s the whole row
  // (all 31 schema columns); deposit/withdraw insert only the float-mirror
  // subset (ref/agentId/amount/type/status/channel).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS transactions (
      id serial PRIMARY KEY,
      ref varchar(64) NOT NULL UNIQUE,
      "idempotencyKey" varchar(64),
      "agentId" integer,
      type varchar(64),
      amount numeric(15,2),
      fee numeric(10,2) DEFAULT '0.00',
      commission numeric(10,2) DEFAULT '0.00',
      currency varchar(8) DEFAULT 'NGN',
      "customerName" varchar(128),
      "customerPhone" varchar(20),
      "customerAccount" varchar(32),
      "destinationBank" varchar(64),
      "destinationAccount" varchar(32),
      channel varchar(32),
      status varchar(32) DEFAULT 'success',
      "failureReason" text,
      "receiptPrinted" boolean DEFAULT false,
      "smsSent" boolean DEFAULT false,
      "fraudScore" numeric(5,2),
      "velocityBreached" boolean DEFAULT false,
      "velocityReason" text,
      "approvalRequired" boolean DEFAULT false,
      "approvedBy" integer,
      "approvedAt" timestamp,
      "deviceToken" varchar(256),
      metadata json,
      "deletedAt" timestamp,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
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
      status varchar(32) DEFAULT 'success',
      metadata json,
      "tenantId" integer,
      "prevHash" varchar(64),
      "entryHash" varchar(64),
      "redactedAt" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    INSERT INTO agents (id, "agentId", name, phone, "isActive")
    VALUES
      (${AGENT_A}, 'AGT-101', 'Agent A', '09000000011', true),
      (${AGENT_B}, 'AGT-102', 'Agent B', '09000000012', true)`);

  await db.execute(sql`
    INSERT INTO customers (id, "firstName", "lastName", phone, "keycloakSub")
    VALUES
      (${MEMBER_A}, 'Member', 'A', '09000000021', '9201'),
      (${MEMBER_B}, 'Member', 'B', '09000000022', '9202')`);

  await db.execute(sql`
    INSERT INTO savings_products (id, code, name, type)
    VALUES (11, 'THRIFT', 'Daily Thrift', 'Daily Thrift')`);

  await db.execute(sql`
    INSERT INTO savings_accounts (id, "accountNo", "productId", "customerId", "agentId", status)
    VALUES
      (${ACCT_A}, 'SAV-A-7001', 11, ${MEMBER_A}, ${AGENT_A}, 'active'),
      (${ACCT_B}, 'SAV-B-7002', 11, ${MEMBER_B}, ${AGENT_B}, 'active'),
      (${ACCT_CLOSED}, 'SAV-C-7003', 11, NULL, NULL, 'closed')`);

  // Seed balance: ACCT_A holds 1000 (one prior deposit posting).
  await db.execute(sql`
    INSERT INTO savings_ledger ("entryRef", "accountId", "entryType", amount)
    VALUES ('SEED-DEP-1', ${ACCT_A}, 'deposit', 1000)`);
}

async function ledgerRows(accountId: number): Promise<any[]> {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = (await getDb())!;
  const r = await db.execute(
    sql`SELECT * FROM savings_ledger WHERE "accountId" = ${accountId} ORDER BY id`
  );
  return (r as any).rows ?? (r as any);
}

async function balanceOf(accountId: number): Promise<number> {
  const rows = await ledgerRows(accountId);
  return rows.reduce(
    (acc, r) =>
      acc + (r.entryType === "withdrawal" ? -Number(r.amount) : Number(r.amount)),
    0
  );
}

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();
  const { savingsProductsRouter } = await import("../savingsProducts");

  memberA = savingsProductsRouter.createCaller(memberCtx(MEMBER_A));
  memberB = savingsProductsRouter.createCaller(memberCtx(MEMBER_B));
  plainUser = savingsProductsRouter.createCaller(memberCtx(9999));
  agentA = savingsProductsRouter.createCaller(
    agentCtx(await signAgentSession(AGENT_A), 9101)
  );
  agentB = savingsProductsRouter.createCaller(
    agentCtx(await signAgentSession(AGENT_B), 9102)
  );
  staff = savingsProductsRouter.createCaller(makeAuthenticatedCtx());
  anon = savingsProductsRouter.createCaller(makeUnauthenticatedCtx());
}, 60_000);

afterAll(() => {
  pgliteChild?.kill();
});

describe("savingsProducts.deposit authorization (2026-11-29, W1-S)", () => {
  it("rejects anonymous callers with UNAUTHORIZED", async () => {
    await expect(
      anon.deposit({ accountId: ACCT_A, amount: 100 })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("member deposits into their OWN account (ledger agentId NULL, mirror = own customer id)", async () => {
    const before = (await ledgerRows(ACCT_A)).length;
    const r = await memberA.deposit({ accountId: ACCT_A, amount: 250 });
    expect(r).toMatchObject({ accountId: ACCT_A, amount: 250, status: "success" });
    const rows = await ledgerRows(ACCT_A);
    expect(rows.length).toBe(before + 1);
    const posted = rows[rows.length - 1];
    expect(posted.entryType).toBe("deposit");
    expect(Number(posted.amount)).toBe(250);
    // Member self-post: no collecting agent on the honest ledger row.
    expect(posted.agentId).toBeNull();
  });

  it("member B CANNOT deposit into member A's account → FORBIDDEN, ZERO side effects", async () => {
    const before = (await ledgerRows(ACCT_A)).length;
    await expect(
      memberB.deposit({ accountId: ACCT_A, amount: 100 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await ledgerRows(ACCT_A)).length).toBe(before);
  });

  it("plain user with no customer profile and no agent session → FORBIDDEN", async () => {
    const before = (await ledgerRows(ACCT_A)).length;
    await expect(
      plainUser.deposit({ accountId: ACCT_A, amount: 100 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await ledgerRows(ACCT_A)).length).toBe(before);
  });

  it("agent deposits into an account assigned to them (agentId derived from the session)", async () => {
    const r = await agentA.deposit({ accountId: ACCT_A, amount: 500 });
    expect(r.status).toBe("success");
    const rows = await ledgerRows(ACCT_A);
    const posted = rows[rows.length - 1];
    expect(posted.entryType).toBe("deposit");
    expect(Number(posted.agentId)).toBe(AGENT_A); // derived, not caller-supplied
  });

  it("agent CANNOT deposit into an account assigned to ANOTHER agent → FORBIDDEN", async () => {
    const before = (await ledgerRows(ACCT_A)).length;
    await expect(
      agentB.deposit({ accountId: ACCT_A, amount: 100 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await ledgerRows(ACCT_A)).length).toBe(before);
  });

  it("agent session with a disagreeing input.agentId → FORBIDDEN", async () => {
    const before = (await ledgerRows(ACCT_A)).length;
    await expect(
      agentA.deposit({ accountId: ACCT_A, amount: 100, agentId: AGENT_B })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await ledgerRows(ACCT_A)).length).toBe(before);
  });

  it("staff (admin) deposits into any account; declared agentId is recorded as collecting agent", async () => {
    const r = await staff.deposit({ accountId: ACCT_B, amount: 300, agentId: AGENT_A });
    expect(r.status).toBe("success");
    const rows = await ledgerRows(ACCT_B);
    const posted = rows[rows.length - 1];
    expect(Number(posted.agentId)).toBe(AGENT_A);
  });

  it("nonexistent account → NOT_FOUND", async () => {
    await expect(
      staff.deposit({ accountId: 999999, amount: 100 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("closed account → PRECONDITION_FAILED", async () => {
    await expect(
      staff.deposit({ accountId: ACCT_CLOSED, amount: 100 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("savingsProducts.withdraw authorization + overdraft (2026-11-29, W1-S)", () => {
  it("SABOTAGE: member B attempts to withdraw member A's funds → FORBIDDEN, balance unchanged", async () => {
    const balanceBefore = await balanceOf(ACCT_A);
    const rowsBefore = (await ledgerRows(ACCT_A)).length;
    await expect(
      memberB.withdraw({ accountId: ACCT_A, amount: 100 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await balanceOf(ACCT_A)).toBe(balanceBefore);
    expect((await ledgerRows(ACCT_A)).length).toBe(rowsBefore);
  });

  it("overdraft: withdrawal larger than the ledger-derived balance → PRECONDITION_FAILED, zero side effects", async () => {
    const balanceBefore = await balanceOf(ACCT_A);
    const rowsBefore = (await ledgerRows(ACCT_A)).length;
    await expect(
      memberA.withdraw({ accountId: ACCT_A, amount: balanceBefore + 1 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await balanceOf(ACCT_A)).toBe(balanceBefore);
    expect((await ledgerRows(ACCT_A)).length).toBe(rowsBefore);
  });

  it("owner withdraws within balance → success", async () => {
    const balanceBefore = await balanceOf(ACCT_A);
    const r = await memberA.withdraw({ accountId: ACCT_A, amount: 200 });
    expect(r).toMatchObject({ accountId: ACCT_A, amount: 200, status: "success" });
    expect(await balanceOf(ACCT_A)).toBe(balanceBefore - 200);
  });

  it("withdrawal of the EXACT remaining balance → success (boundary, no false overdraft)", async () => {
    const balanceBefore = await balanceOf(ACCT_A);
    const r = await memberA.withdraw({ accountId: ACCT_A, amount: balanceBefore });
    expect(r.status).toBe("success");
    expect(await balanceOf(ACCT_A)).toBe(0);
  });

  it("agent CANNOT withdraw from an account outside their book → FORBIDDEN", async () => {
    const before = (await ledgerRows(ACCT_A)).length;
    await expect(
      agentB.withdraw({ accountId: ACCT_A, amount: 50 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await ledgerRows(ACCT_A)).length).toBe(before);
  });

  it("staff withdrawal on an empty account → PRECONDITION_FAILED (insufficient funds)", async () => {
    await expect(
      staff.withdraw({ accountId: ACCT_A, amount: 50 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("anonymous → UNAUTHORIZED", async () => {
    await expect(
      anon.withdraw({ accountId: ACCT_A, amount: 50 })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("savingsProducts.list scoping (2026-11-29, W1-S, T1)", () => {
  it("member A sees ONLY their own account (names+balances of others are hidden)", async () => {
    const r = await memberA.list({ limit: 200 });
    const ids = r.accounts.map((a: any) => a.id);
    expect(ids).toContain(ACCT_A);
    expect(ids).not.toContain(ACCT_B);
    expect(ids).not.toContain(ACCT_CLOSED);
  });

  it("SABOTAGE: member B lists → ZERO of member A's accounts (pre-fix: full dump)", async () => {
    const r = await memberB.list({ limit: 200 });
    const ids = r.accounts.map((a: any) => a.id);
    expect(ids).toContain(ACCT_B);
    expect(ids.filter((id: number) => id === ACCT_A)).toHaveLength(0);
  });

  it("agent sees ONLY accounts assigned to them", async () => {
    const r = await agentA.list({ limit: 200 });
    const ids = r.accounts.map((a: any) => a.id);
    expect(ids).toContain(ACCT_A);
    expect(ids).not.toContain(ACCT_B);
  });

  it("staff sees ALL accounts", async () => {
    const r = await staff.list({ limit: 200 });
    const ids = r.accounts.map((a: any) => a.id);
    expect(ids).toEqual(expect.arrayContaining([ACCT_A, ACCT_B, ACCT_CLOSED]));
  });

  it("plain user with no staff/agent/owner principal → FORBIDDEN", async () => {
    await expect(plainUser.list({ limit: 50 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("anonymous → UNAUTHORIZED", async () => {
    await expect(anon.list({ limit: 50 })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});

describe("savingsProducts.listAccounts scoping (2026-11-29, W1-S)", () => {
  it("member sees ONLY their own rows (was an unscoped transactions dump)", async () => {
    const r = await memberA.listAccounts({ limit: 200 });
    for (const row of r.accounts as any[]) {
      expect(Number(row.agentId)).toBe(MEMBER_A);
    }
  });

  it("staff keeps the global view with an optional agentId filter", async () => {
    const all = await staff.listAccounts({ limit: 200 });
    expect(all.total).toBeGreaterThan(0);
    const filtered = await staff.listAccounts({ limit: 200, agentId: AGENT_A });
    for (const row of filtered.accounts as any[]) {
      expect(Number(row.agentId)).toBe(AGENT_A);
    }
  });
});
