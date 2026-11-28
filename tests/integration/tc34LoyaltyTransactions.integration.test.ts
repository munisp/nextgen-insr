/**
 * tc34LoyaltyTransactions.integration.test.ts — T-C3-4 (2026-11-28, C4a)
 * REAL-DB (PGlite) proof that the loyalty points ledger is no longer an
 * orphaned table:
 *
 *   ROOT CAUSE under test: loyalty_transactions was defined ONLY in
 *   drizzle/insurance-extended-schema.ts:75, which the canonical schema
 *   chain (drizzle/schema.ts — the path drizzle.config.ts reads) never
 *   exported, and no migration created the table. The three writers in
 *   server/routers/promotions.ts (earnPoints :422, redeemPoints :511,
 *   applyReferral :628/:634) therefore failed 42P01 in production.
 *
 *   Legs:
 *     1. WIRING — drizzle/schema.ts re-exports loyaltyTransactions (the
 *        SAME pgTable object the router imports from the sidecar), and the
 *        real migration file drizzle/0095_loyalty_transactions.sql — read
 *        from disk and executed verbatim against this database — creates
 *        the table with exactly the columns the writers use. The suite
 *        never hand-creates loyalty_transactions: if 0095 drifts from the
 *        sidecar definition, the router writes below fail loudly.
 *     2. earnPoints persists a +points ledger row (with orderId) and the
 *        account balance reflects it.
 *     3. redeemPoints persists a -points 'redemption' ledger row after the
 *        atomic balance-guarded debit.
 *     4. redeemPoints with insufficient balance fails CLOSED (BAD_REQUEST)
 *        and writes NO ledger row; the balance is untouched.
 *     5. applyReferral persists BOTH referral ledger rows inside the claim
 *        transaction and credits both parties (500 pts each).
 *     6. A repeat applyReferral fails CLOSED (CONFLICT): no double credit,
 *        no duplicate ledger rows.
 *     7. Crash-atomicity: a DEFERRED constraint trigger forces the
 *        applyReferral transaction to fail at COMMIT; the whole
 *        transaction rolls back (referredBy stays NULL, no points, no
 *        ledger rows), and a retry after the injected fault is removed
 *        succeeds — no permanent locked-unpaid state.
 *
 * Harness mirrors ./w31dLoyaltyReferral.integration.test.ts (W31-D):
 * spawned PGlite wire server (tests/integration/setup/pgliteServer.mjs),
 * allocFreePort, POSTGRES_URL/DATABASE_URL set before importing server/db,
 * dynamic router imports, raw-SQL seeds, createCaller against the real
 * routers. No mocks on the procedures under test; no seed shortcuts — the
 * ledger table comes from the actual migration file, and the prerequisite
 * tables (loyalty_accounts, customers, audit_log) carry schema-verbatim
 * columns for everything the procedures touch (FKs omitted — joins are by
 * value, same convention as the K-wave/W31-D harnesses).
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { getTableName } from "drizzle-orm";
import type { TrpcContext } from "../../server/_core/context";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same two-levels-up repo-root convention as the other ported suites.
const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  "drizzle",
  "0095_loyalty_transactions.sql"
);

async function allocFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
  });
}
const PGLITE_PORT = await allocFreePort();
const DB_URL = `postgres://postgres:postgres@127.0.0.1:${PGLITE_PORT}/postgres`;

let child: ChildProcess;
let promotionsRouter: typeof import("../../server/routers/promotions").promotionsRouter;
let getDb: typeof import("../../server/db").getDb;
let getPool: typeof import("../../server/db").getPool;

function waitReady(proc: ChildProcess, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("PGlite not ready")), timeoutMs);
    let stderr = "";
    proc.stderr?.on("data", c => (stderr += String(c)));
    proc.stdout?.on("data", c => {
      if (String(c).includes("PGLITE_READY")) {
        clearTimeout(t);
        resolve();
      }
    });
    proc.on("exit", code => {
      clearTimeout(t);
      reject(new Error(`PGlite exited early (${code})\n${stderr}`));
    });
  });
}

function ctxFor(user: TrpcContext["user"]) {
  return {
    req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } },
    res: {},
    user,
  } as unknown as TrpcContext;
}

// Session-bound caller identities (2026-11-28): all three writers derive
// the customer from customers.keycloakSub = String(ctx.user.id) — the
// H2/AB-12 discipline pinned by the W31-D/W32-B contracts. The seeds below
// wire these ids up.
const referrerUser = {
  id: 950041, // session → customer 601 (owns referral code REFC4A0001)
  email: "referrer@tc34.test",
  name: "Referral Owner",
  role: "user",
  keycloakSub: "k-tc34-referrer",
} as unknown as TrpcContext["user"];
const earnerUser = {
  id: 950042, // session → customer 602 (earn/redeem legs)
  email: "earner@tc34.test",
  name: "Points Earner",
  role: "user",
  keycloakSub: "k-tc34-earner",
} as unknown as TrpcContext["user"];
const refereeUser = {
  id: 950043, // session → customer 603 (referral success/repeat legs)
  email: "referee@tc34.test",
  name: "Referral Referee",
  role: "user",
  keycloakSub: "k-tc34-referee",
} as unknown as TrpcContext["user"];
const crashUser = {
  id: 950044, // session → customer 604 (crash-atomicity leg)
  email: "crash@tc34.test",
  name: "Crash Caller",
  role: "user",
  keycloakSub: "k-tc34-crash",
} as unknown as TrpcContext["user"];

// Prerequisite DDL — schema-verbatim column names/types for every column
// the procedures under test touch. loyalty_accounts is transcribed from the
// ROOT sidecar definition (drizzle/insurance-extended-schema.ts — single-
// tenant, NO tenantId/userId columns); customers carries the session-
// binding columns; audit_log carries the columns writeAuditLog's hash-chain
// insert requires (cf. the 2026-11-28 C3 Item-4 note in the W31-D suite).
// loyalty_transactions is deliberately ABSENT here — it is created by the
// real migration file in beforeAll (leg 1 proves this).
const DDL = `
CREATE TABLE IF NOT EXISTS "loyalty_accounts" (
  "id" serial PRIMARY KEY,
  "customerId" integer NOT NULL,
  "points" integer DEFAULT 0 NOT NULL,
  "lifetimePoints" integer DEFAULT 0 NOT NULL,
  "tier" varchar(16) DEFAULT 'bronze' NOT NULL,
  "referralCode" varchar(16) NOT NULL,
  "referredBy" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "customers" (
  "id" serial PRIMARY KEY,
  "firstName" varchar(64) NOT NULL,
  "lastName" varchar(64) NOT NULL,
  "phone" varchar(20) NOT NULL UNIQUE,
  "keycloakSub" varchar(128) UNIQUE
);
CREATE TABLE IF NOT EXISTS "audit_log" (
  "id" bigserial PRIMARY KEY,
  "agentId" integer,
  "userId" varchar(32),
  "action" varchar(128) NOT NULL,
  "resource" varchar(64),
  "resourceId" varchar(64),
  "ipAddress" varchar(45),
  "userAgent" varchar(256),
  "status" varchar(32) DEFAULT 'success',
  "metadata" json,
  "tenantId" integer,
  "prevHash" varchar(64),
  "entryHash" varchar(64),
  "redactedAt" timestamp,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
`;

async function exec(sql: string) {
  const db = (await getDb())!;
  return db.execute(sql as never);
}

/**
 * Retry a read while the PGlite-wire desynced connection settles (same
 * 2026-11-28 C3 Item-4 harness fix as W31-D). Fails loudly after the
 * retries — presence is still asserted, not waived.
 */
async function retryRead<T>(fn: () => Promise<T | undefined>, tries = 20, delayMs = 250): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (last !== undefined && !(Array.isArray(last) && last.length === 0)) return last;
    await new Promise(r => setTimeout(r, delayMs));
  }
  return last as T;
}

async function expectTrpcCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    throw new Error(`expected TRPCError ${code}, but call succeeded`);
  } catch (err) {
    expect((err as { code?: string }).code).toBe(code);
  }
}

async function loyaltyAccountById(id: number) {
  const db = (await getDb())!;
  const rows = await db.execute(
    `SELECT "id", "customerId", "points", "lifetimePoints", "referredBy" FROM "loyalty_accounts" WHERE "id" = ${id}` as never
  );
  return (rows as unknown as { rows: Record<string, unknown>[] }).rows[0] as {
    id: number;
    customerId: number;
    points: number;
    lifetimePoints: number;
    referredBy: number | null;
  };
}

async function ledgerRows(where: string) {
  const db = (await getDb())!;
  const rows = await db.execute(
    `SELECT "id", "accountId", "points", "type", "description", "orderId" FROM "loyalty_transactions" WHERE ${where} ORDER BY "id"` as never
  );
  return (rows as unknown as { rows: Record<string, unknown>[] }).rows as {
    id: number;
    accountId: number;
    points: number;
    type: string;
    description: string | null;
    orderId: number | null;
  }[];
}

async function seed() {
  // ── Loyalty accounts (root sidecar shape) ─────────────────────────────
  // 1 REFC4A0001 = the REFERRER (customerId 601, 1000 pts / 1000 lifetime).
  // 2 REFC4A0002 = the REFEREE (customerId 603, 0 pts, referredBy NULL).
  // 3 REFC4A0003 = the CRASH-ATOMICITY referee (customerId 604, 0 pts,
  //   referredBy NULL).
  // The earner/redeemer (customerId 602) intentionally has NO account —
  // earnPoints' get-or-create branch must create it for real.
  await exec(`INSERT INTO "loyalty_accounts"
    ("id", "customerId", "points", "lifetimePoints", "tier", "referralCode", "referredBy") VALUES
    (1, 601, 1000, 1000, 'bronze', 'REFC4A0001', NULL),
    (2, 603, 0, 0, 'bronze', 'REFC4A0002', NULL),
    (3, 604, 0, 0, 'bronze', 'REFC4A0003', NULL)`);
  // Advance the serial sequence past the explicit seed ids so earnPoints'
  // get-or-create INSERT (id DEFAULT) does not collide (23505) — the
  // created account must receive id 4 honestly.
  await exec(
    `SELECT setval(pg_get_serial_sequence('"loyalty_accounts"', 'id'), 3)`
  );

  // ── Customers: session-binding targets (keycloakSub = String(user.id)) ─
  await exec(`INSERT INTO "customers" ("id", "firstName", "lastName", "phone", "keycloakSub") VALUES
    (601, 'Rita', 'Referrer', '08031000601', '950041'),
    (602, 'Erin', 'Earner', '08031000602', '950042'),
    (603, 'Ray', 'Referee', '08031000603', '950043'),
    (604, 'Cole', 'Crash', '08031000604', '950044')`);
}

describe("T-C3-4: loyalty_transactions ledger persistence (real PGlite DB, real migration 0095)", () => {
  beforeAll(async () => {
    child = spawn(
      process.execPath,
      [path.join(REPO_ROOT, "tests/integration/setup/pgliteServer.mjs")],
      {
        env: { ...process.env, PGLITE_PORT: String(PGLITE_PORT) },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    await waitReady(child);
    process.env.DATABASE_URL = DB_URL;
    // Root server/db prefers POSTGRES_URL (2026-11-28 C3 port adaptation,
    // same as W31-D): point it at THIS suite's spawned PGlite.
    process.env.POSTGRES_URL = DB_URL;
    const dbMod = await import("../../server/db");
    getDb = dbMod.getDb;
    getPool = dbMod.getPool;
    ({ promotionsRouter } = await import("../../server/routers/promotions"));
    const db = (await getDb())!;
    await db.execute(DDL as never);
    // The ledger table must NOT exist before the migration runs — this
    // suite proves the migration creates it (no hand-DDL shortcut).
    const before = await db.execute(
      `SELECT count(*)::int AS c FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'loyalty_transactions'` as never
    );
    expect((before as unknown as { rows: { c: number }[] }).rows[0].c).toBe(0);
    // Apply the REAL migration file, verbatim, from disk.
    const migrationSql = fs.readFileSync(MIGRATION_PATH, "utf-8");
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS "loyalty_transactions"');
    await db.execute(migrationSql as never);
    await seed();
  }, 120_000);

  afterAll(async () => {
    try {
      const pool = await getPool?.();
      await pool?.end();
    } catch {
      // best-effort cleanup; teardown must not mask a test failure
    }
    child?.kill("SIGTERM");
  });

  it("wires loyaltyTransactions into drizzle/schema.ts and migration 0095 creates the exact writer columns", async () => {
    // Wiring fix: the canonical schema chain re-exports the SAME pgTable
    // object the router uses (single source of truth — no forked def).
    const schema = await import("../../drizzle/schema");
    const sidecar = await import("../../drizzle/insurance-extended-schema");
    expect(schema.loyaltyTransactions).toBe(sidecar.loyaltyTransactions);
    expect(getTableName(schema.loyaltyTransactions)).toBe("loyalty_transactions");
    // The migration (applied in beforeAll) materialized the table with
    // exactly the columns the three writers insert — nothing invented.
    const db = (await getDb())!;
    const cols = await db.execute(
      `SELECT column_name AS name, data_type AS type, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'loyalty_transactions' ORDER BY ordinal_position` as never
    );
    const names = (cols as unknown as { rows: { name: string }[] }).rows.map(r => r.name);
    expect(names).toEqual([
      "id",
      "accountId",
      "points",
      "type",
      "description",
      "orderId",
      "createdAt",
    ]);
  });

  it("earnPoints persists a +points ledger row (orderId included) and credits the account", async () => {
    const caller = promotionsRouter.createCaller(ctxFor(earnerUser));
    const res = await caller.earnPoints({
      points: 250,
      type: "purchase",
      orderId: 9001,
    });
    expect(res.points).toBe(250);
    expect(res.lifetimePoints).toBe(250);
    // get-or-create branch created account 4 for customer 602 for real.
    const account = await retryRead(() => loyaltyAccountById(4));
    expect(account.customerId).toBe(602);
    expect(account.points).toBe(250);
    expect(account.lifetimePoints).toBe(250);
    const rows = await retryRead(() => ledgerRows(`"accountId" = 4`));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId: 4,
      points: 250,
      type: "purchase",
      description: "Earned 250 points from purchase",
      orderId: 9001,
    });
  });

  it("redeemPoints persists a -points 'redemption' ledger row after the guarded debit", async () => {
    const caller = promotionsRouter.createCaller(ctxFor(earnerUser));
    const res = await caller.redeemPoints({ points: 100 });
    expect(res.redeemed).toBe(100);
    expect(res.remainingPoints).toBe(150);
    const account = await retryRead(() => loyaltyAccountById(4));
    expect(account.points).toBe(150);
    expect(account.lifetimePoints).toBe(250); // lifetime never decrements
    const rows = await retryRead(() =>
      ledgerRows(`"accountId" = 4 AND "type" = 'redemption'`)
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId: 4,
      points: -100,
      type: "redemption",
      description: "Redeemed 100 points",
      orderId: null,
    });
  });

  it("redeemPoints with insufficient balance fails CLOSED — no ledger row, balance untouched", async () => {
    const caller = promotionsRouter.createCaller(ctxFor(earnerUser));
    await expectTrpcCode(caller.redeemPoints({ points: 9999 }), "BAD_REQUEST");
    const account = await retryRead(() => loyaltyAccountById(4));
    expect(account.points).toBe(150);
    const rows = await retryRead(() =>
      ledgerRows(`"accountId" = 4 AND "type" = 'redemption'`)
    );
    expect(rows).toHaveLength(1); // still only the row from the prior leg
  });

  it("applyReferral persists BOTH referral ledger rows inside the claim transaction", async () => {
    const caller = promotionsRouter.createCaller(ctxFor(refereeUser));
    const res = await caller.applyReferral({ referralCode: "REFC4A0001" });
    expect(res.success).toBe(true);
    expect(res.referrerBonus).toBe(500);
    expect(res.referreeBonus).toBe(500);
    // Atomic one-time claim landed on account 2 (customer 603).
    const referee = await retryRead(() => loyaltyAccountById(2));
    expect(referee.referredBy).toBe(601);
    expect(referee.points).toBe(500);
    expect(referee.lifetimePoints).toBe(500);
    const referrer = await retryRead(() => loyaltyAccountById(1));
    expect(referrer.points).toBe(1500);
    expect(referrer.lifetimePoints).toBe(1500);
    const rows = await retryRead(() => ledgerRows(`"type" = 'referral'`));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      accountId: 1,
      points: 500,
      type: "referral",
      description: "Referral bonus for customer 603",
    });
    expect(rows[1]).toMatchObject({
      accountId: 2,
      points: 500,
      type: "referral",
      description: "Welcome referral bonus",
    });
  });

  it("a repeat applyReferral fails CLOSED (CONFLICT) — no double credit, no duplicate ledger rows", async () => {
    const caller = promotionsRouter.createCaller(ctxFor(refereeUser));
    await expectTrpcCode(
      caller.applyReferral({ referralCode: "REFC4A0001" }),
      "CONFLICT"
    );
    const referee = await retryRead(() => loyaltyAccountById(2));
    expect(referee.referredBy).toBe(601);
    expect(referee.points).toBe(500);
    const referrer = await retryRead(() => loyaltyAccountById(1));
    expect(referrer.points).toBe(1500);
    const rows = await retryRead(() => ledgerRows(`"type" = 'referral'`));
    expect(rows).toHaveLength(2);
  });

  it("applyReferral is crash-atomic: a mid-transaction failure rolls back claim, credits AND ledger rows", async () => {
    // DB-layer failure injection against the real procedure (not a mock):
    // a DEFERRED constraint trigger aborts the procedure's transaction at
    // COMMIT time. Deferred-by-design — the W32-B investigation (2026-11-27,
    // PR #347 CI fix) documented that an IMMEDIATE mid-statement RAISE
    // desyncs the pglite-socket 0.2.11 extended query protocol; the
    // deferred form keeps identical crash-atomicity semantics (commit fails
    // ⇒ full rollback) with a protocol-aligned error reply. AFTER UPDATE on
    // loyalty_accounts because applyReferral performs no INSERT into it.
    await exec(`
      CREATE OR REPLACE FUNCTION tc34_abort_credit() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'tc34 injected crash: credit failed at commit';
      END;
      $fn$ LANGUAGE plpgsql
    `);
    await exec(`
      CREATE CONSTRAINT TRIGGER tc34_abort_credit
      AFTER UPDATE ON "loyalty_accounts"
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.id = 3)
      EXECUTE FUNCTION tc34_abort_credit()
    `);
    try {
      const caller = promotionsRouter.createCaller(ctxFor(crashUser));
      // The deferred trigger's RAISE fails the COMMIT; a pg error is not a
      // TRPCError → surfaces as INTERNAL_SERVER_ERROR. The failure mode
      // that matters is the rollback asserted below.
      await expectTrpcCode(
        caller.applyReferral({ referralCode: "REFC4A0001" }),
        "INTERNAL_SERVER_ERROR"
      );
    } finally {
      await exec(`DROP TRIGGER IF EXISTS tc34_abort_credit ON "loyalty_accounts"`);
      await exec(`DROP FUNCTION IF EXISTS tc34_abort_credit()`);
    }
    // Full rollback: no locked-unpaid claim on account 3 (customer 604),
    // no credits, and the two ledger rows the aborted call attempted are
    // gone (ledger count stays at the 2 rows from the success leg).
    const crashReferee = await retryRead(() => loyaltyAccountById(3));
    expect(crashReferee.referredBy).toBeNull();
    expect(crashReferee.points).toBe(0);
    expect(crashReferee.lifetimePoints).toBe(0);
    const referrer = await retryRead(() => loyaltyAccountById(1));
    expect(referrer.points).toBe(1500);
    const rows = await retryRead(() => ledgerRows(`"type" = 'referral'`));
    expect(rows).toHaveLength(2);
    // And the retry the old code would have permanently blocked succeeds —
    // claim, credits and both ledger rows land together this time.
    const retry = await promotionsRouter
      .createCaller(ctxFor(crashUser))
      .applyReferral({ referralCode: "REFC4A0001" });
    expect(retry.success).toBe(true);
    const recovered = await retryRead(() => loyaltyAccountById(3));
    expect(recovered.referredBy).toBe(601);
    expect(recovered.points).toBe(500);
    const finalRows = await retryRead(() => ledgerRows(`"type" = 'referral'`));
    expect(finalRows).toHaveLength(4);
  });
});
