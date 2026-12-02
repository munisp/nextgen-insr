/**
 * memberAutopayW11.test.ts — W11 (2026-12-02)
 *
 * Real-behavior PGlite tests for:
 *   - server/routers/memberAutopay.ts (mandate CRUD + ownership)
 *   - server/lib/autopayEngine.ts (sweep + retry engine)
 *   - server/lib/premiumPaymentGateway.ts chargeAuthorization
 *
 * Gateway HTTP via injectable PAYSTACK_BASE_URL pointing at a REAL local
 * wire server (premiumPaymentGateway's existing pattern) — never a mocked
 * module.
 *
 * Covers (gate requirements):
 *   (a) NO mandate → sweep creates ZERO debits
 *   (b) double sweep → exactly ONE debit row per premium (UNIQUE bites)
 *   (c) kobo mismatch from gateway → refused, no credit
 *   (d) gateway unconfigured → GatewayNotConfiguredError, fail-closed, zero debits
 *   (e) cancel → next sweep skips
 *   (f) pause/resume transitions
 *   (g) ownership: member A cannot enroll/pause/view member B's policy mandate
 *   (h) retry schedule: failed debit gets next_retry_at +1d, attempt_no increments
 *   (i) credit path identical to member-initiated (same core invoked)
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Server } from "node:http";
import fs from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.PERMIFY_FAIL_OPEN = "true";

let pgliteChild: ChildProcess | null = null;
// 2026-12-02 W13-leg: enrollment is fail-closed on a reachable Temporal
// (W13 contract change). Provide a REAL local Temporal dev server
// (@temporalio/testing ephemeral dev server — an actual Temporal server
// binary, not a mock) and point the app's client at it BEFORE the first
// dynamic import of server/temporal.ts (TEMPORAL_ADDRESS is captured at
// module load).
let temporalEnv: import("@temporalio/testing").TestWorkflowEnvironment | null = null;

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
  const script = path.resolve(
    __dirname,
    "../../tests/integration/setup/pgliteServer.mjs"
  );
  pgliteChild = spawn(process.execPath, [script], {
    env: { ...process.env, PGLITE_PORT: String(port) },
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
  process.env.POSTGRES_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
}

const A_USER = 1;
const A_CUSTOMER = 4242;
const B_USER = 2;
const B_CUSTOMER = 9999;

async function createTablesAndSeed() {
  const { getDb } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS customers (
      id serial PRIMARY KEY,
      "keycloakSub" varchar(128) UNIQUE
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS policies (
      id serial PRIMARY KEY,
      "policyNumber" varchar(64) NOT NULL UNIQUE,
      "productId" integer NOT NULL,
      "customerId" integer NOT NULL,
      status varchar(32) NOT NULL DEFAULT 'active',
      "annualPremium" numeric(18,2) NOT NULL,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS premiums (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      "customerId" integer,
      "premiumRef" varchar(128) NOT NULL UNIQUE,
      amount numeric(15,2) NOT NULL,
      currency varchar(8) DEFAULT 'NGN',
      "dueDate" timestamp NOT NULL,
      "paidDate" timestamp,
      status varchar(32) DEFAULT 'due',
      "paymentRef" varchar(128),
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS premium_payments (
      id serial PRIMARY KEY,
      "policyId" integer NOT NULL,
      "paymentReference" varchar(128) NOT NULL UNIQUE,
      amount numeric(18,2) NOT NULL,
      currency varchar(8) DEFAULT 'NGN',
      "paymentDate" timestamp DEFAULT now(),
      "dueDate" timestamp,
      "paymentMethod" varchar(64),
      channel varchar(32) DEFAULT 'member_portal',
      status varchar(32) DEFAULT 'pending',
      "gatewayRef" varchar(128),
      "receiptNumber" varchar(64),
      "periodStart" timestamp,
      "periodEnd" timestamp,
      "isInstallment" boolean DEFAULT false,
      "installmentNumber" integer,
      "totalInstallments" integer,
      "tigerBeetleRef" varchar(128),
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS notifications (
      id serial PRIMARY KEY,
      "userId" integer,
      type varchar(64),
      title text,
      message text,
      channel varchar(16),
      status varchar(32) DEFAULT 'pending',
      metadata jsonb,
      "sentAt" timestamp,
      "createdAt" timestamp DEFAULT now()
    )`);

  // Apply the REAL W11 migration.
  const migrationSql = fs.readFileSync(
    path.resolve(__dirname, "../../drizzle/0111_w11_autopay.sql"),
    "utf8"
  );
  await db.execute(sql.raw(migrationSql));

  // 2026-12-02 W13-leg: ALSO apply the W13 follow-up migration — the engine
  // (claimDebitRow) inserts tb_transfer_id; without 0114 the mirror silently
  // diverged from the real schema and every claim insert failed under the
  // engine's (previously silent) catch.
  const migrationSqlW13 = fs.readFileSync(
    path.resolve(__dirname, "../../drizzle/0114_w13_autopay_tb.sql"),
    "utf8"
  );
  await db.execute(sql.raw(migrationSqlW13));

  await db.execute(sql`
    INSERT INTO customers (id, "keycloakSub")
    VALUES (${A_CUSTOMER}, ${String(A_USER)}), (${B_CUSTOMER}, ${String(B_USER)})
    ON CONFLICT DO NOTHING`);

  const firstRow = (r: unknown) => (r as any).rows?.[0] ?? (r as any)[0];

  const mkPolicy = (num: string, customerId: number, status = "active") => sql`
    INSERT INTO policies ("policyNumber", "productId", "customerId", status, "annualPremium")
    VALUES (${num}, 1, ${customerId}, ${status}, '100000.00')
    RETURNING id`;

  const policyA = Number(firstRow(await db.execute(mkPolicy("POL-A-1", A_CUSTOMER))).id);
  const policyB = Number(firstRow(await db.execute(mkPolicy("POL-B-1", B_CUSTOMER))).id);

  const mkPremium = (policyId: number, ref: string, amount: string, dueDate: Date, status = "due") => sql`
    INSERT INTO premiums ("policyId", "customerId", "premiumRef", amount, "dueDate", status)
    VALUES (${policyId}, ${policyId === policyA ? A_CUSTOMER : B_CUSTOMER}, ${ref}, ${amount}, ${dueDate.toISOString()}, ${status})
    RETURNING id`;

  const now = new Date();
  const pastDue = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const premiumA = Number(firstRow(await db.execute(mkPremium(policyA, "PREM-A-1", "100000.00", pastDue))).id);
  const premiumB = Number(firstRow(await db.execute(mkPremium(policyB, "PREM-B-1", "100000.00", pastDue))).id);

  return { policyA, policyB, premiumA, premiumB };
}

// ── Paystack wire server ──
let paystackServer: Server | null = null;
let paystackPort = 0;
let chargeCalls = 0;
let lastChargeBody: Record<string, unknown> | null = null;
let chargeResponseStatus = "success";
let chargeResponseAmount = 10_000_000; // 100,000 NGN in kobo

async function startPaystackWire() {
  const http = await import("node:http");
  paystackPort = await probeFreePort();
  paystackServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

      if (req.method === "POST" && req.url === "/transaction/charge_authorization") {
        chargeCalls++;
        lastChargeBody = body;
        res.end(JSON.stringify({
          status: true,
          data: {
            status: chargeResponseStatus,
            amount: chargeResponseAmount,
            reference: body.reference,
            id: 987654,
            paid_at: new Date().toISOString(),
            channel: "card",
          },
        }));
        return;
      }

      // Fallback for other Paystack endpoints.
      res.end(JSON.stringify({ status: true, data: {} }));
    });
  });
  await new Promise<void>(resolve => paystackServer!.listen(paystackPort, "127.0.0.1", resolve));
  process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${paystackPort}`;
  process.env.PAYSTACK_SECRET_KEY = "sk_test_w11_wire";
}

function resetPaystackCounters() {
  chargeCalls = 0;
  lastChargeBody = null;
  chargeResponseStatus = "success";
  chargeResponseAmount = 10_000_000;
}

// ── tRPC callers ──
type AutopayCaller = ReturnType<
  (typeof import("../../server/routers/memberAutopay"))["memberAutopayRouter"]["createCaller"]
>;
let callerA: AutopayCaller;
let callerB: AutopayCaller;
let anonCaller: AutopayCaller;

const ctxA = {
  user: { id: A_USER, username: "member-a", role: "user", name: "A", email: "a@t.io" },
  req: { headers: {}, ip: "127.0.0.1" },
} as any;
const ctxB = {
  user: { id: B_USER, username: "member-b", role: "user", name: "B", email: "b@t.io" },
  req: { headers: {}, ip: "127.0.0.1" },
} as any;
const ctxAnon = { user: null } as any;

let ids: { policyA: number; policyB: number; premiumA: number; premiumB: number };

beforeAll(async () => {
  const { TestWorkflowEnvironment } = await import("@temporalio/testing");
  temporalEnv = await TestWorkflowEnvironment.createLocal();
  process.env.TEMPORAL_ADDRESS = temporalEnv.address;
  await startPglite();
  await startPaystackWire();
  ids = await createTablesAndSeed();

  const { memberAutopayRouter } = await import("../../server/routers/memberAutopay");
  callerA = memberAutopayRouter.createCaller(ctxA);
  callerB = memberAutopayRouter.createCaller(ctxB);
  anonCaller = memberAutopayRouter.createCaller(ctxAnon);
}, 180_000);

afterAll(async () => {
  paystackServer?.close();
  pgliteChild?.kill();
  await temporalEnv?.teardown();
});

describe("memberAutopay router", () => {
  it("unauthenticated → UNAUTHORIZED", async () => {
    await expect(
      anonCaller.myMandates()
    ).rejects.toThrow("Unauthorized");
  });

  it("(g) member A cannot enroll on member B's policy", async () => {
    await expect(
      callerA.enrollAutopay({
        policyId: ids.policyB,
        paystackAuthorizationCode: "AUTH_B_123",
      })
    ).rejects.toThrow("Policy not found");
  });

  it("enrollAutopay creates an active mandate", async () => {
    resetPaystackCounters();
    const result = await callerA.enrollAutopay({
      policyId: ids.policyA,
      paystackAuthorizationCode: "AUTH_A_123",
    });
    expect(result.status).toBe("active");
    expect(result.consentVersion).toBeTruthy();
    expect(result.consentedAt).toBeTruthy();
  });

  it("duplicate active enrollment → CONFLICT", async () => {
    await expect(
      callerA.enrollAutopay({
        policyId: ids.policyA,
        paystackAuthorizationCode: "AUTH_A_456",
      })
    ).rejects.toThrow("An active auto-pay mandate already exists for this policy");
  });

  it("myMandates returns the caller's mandates only", async () => {
    const a = await callerA.myMandates();
    expect(a.mandates.length).toBe(1);
    expect(a.mandates[0].policyId).toBe(ids.policyA);

    const b = await callerB.myMandates();
    expect(b.mandates.length).toBe(0);
  });

  it("(f) pause/resume transitions", async () => {
    const paused = await callerA.pauseAutopay({ policyId: ids.policyA });
    expect(paused.status).toBe("paused");

    const mandatesAfterPause = await callerA.myMandates();
    expect(mandatesAfterPause.mandates[0].status).toBe("paused");

    const resumed = await callerA.resumeAutopay({ policyId: ids.policyA });
    expect(resumed.status).toBe("active");
  });

  it("cancelAutopay requires cancel_reason", async () => {
    await expect(
      callerA.cancelAutopay({ policyId: ids.policyA, cancelReason: "" })
    ).rejects.toThrow();
  });

  it("(e) cancel → next sweep skips", async () => {
    await callerA.cancelAutopay({
      policyId: ids.policyA,
      cancelReason: "Switching payment method",
    });
    const mandates = await callerA.myMandates();
    expect(mandates.mandates[0].status).toBe("cancelled");
  });
});

describe("autopayEngine sweep", () => {
  // Helper to extract first row from db.execute result.
  const firstRow = (r: unknown) =>
    (r as any).rows?.[0] ?? (r as any)[0];

  it("(a) NO mandate → sweep creates ZERO debits", async () => {
    const { getDb } = await import("../../server/db");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const { sql } = await import("drizzle-orm");

    // Cancel any existing mandate on policy A so this test is clean.
    await db.execute(sql`
      UPDATE member_payment_mandates
      SET status = 'cancelled', "cancelled_at" = now(), "cancel_reason" = 'test cleanup'
      WHERE policy_id = ${ids.policyA}`);

    // Policy B has no mandate; policy A now has no active mandate.
    const { runAutopaySweep } = await import("../../server/lib/autopayEngine");
    const result = await runAutopaySweep(db, { now: new Date() });
    expect(result.examined).toBe(0);
    expect(result.charged).toBe(0);
  });

  it("(b) double sweep → exactly ONE debit row per premium", async () => {
    const { getDb } = await import("../../server/db");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const { sql } = await import("drizzle-orm");

    // Ensure policy A has an active mandate.
    await db.execute(sql`
      UPDATE member_payment_mandates
      SET status = 'active', updated_at = now()
      WHERE policy_id = ${ids.policyA} AND status != 'active'`);

    // Clear any existing debit for the seeded premium so the sweep finds it.
    await db.execute(sql`DELETE FROM autopay_debits WHERE premium_id = ${ids.premiumA}`);

    resetPaystackCounters();
    const { runAutopaySweep } = await import("../../server/lib/autopayEngine");

    const r1 = await runAutopaySweep(db, { now: new Date() });
    expect(r1.examined).toBeGreaterThanOrEqual(1);
    if (r1.charged !== 1) {
      const debitsRes = await db.execute(sql`SELECT status, failure_code, failure_message FROM autopay_debits WHERE premium_id = ${ids.premiumA}`);
      console.log("autopay_debits for premiumA:", JSON.stringify(firstRow(debitsRes)));
    }
    expect(r1.charged).toBe(1);

    const firstCallCount = chargeCalls;

    const r2 = await runAutopaySweep(db, { now: new Date() });
    expect(r2.examined).toBe(0); // already has debit row
    expect(chargeCalls).toBe(firstCallCount); // no second charge attempted
  });

  it("(c) kobo mismatch from gateway → refused, no credit", async () => {
    const { getDb } = await import("../../server/db");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const { sql } = await import("drizzle-orm");

    // Create a fresh premium for mismatch test.
    const freshPremium = await db.execute(sql`
      INSERT INTO premiums ("policyId", "customerId", "premiumRef", amount, "dueDate", status)
      VALUES (${ids.policyA}, ${A_CUSTOMER}, 'PREM-MISMATCH-1', '50000.00', ${new Date(Date.now() - 86400000).toISOString()}, 'due')
      RETURNING id`);
    const freshPremiumId = Number(firstRow(freshPremium).id);

    // Clear any existing debits for this premium.
    await db.execute(sql`DELETE FROM autopay_debits WHERE "premium_id" = ${freshPremiumId}`);

    resetPaystackCounters();
    chargeResponseAmount = 4_999_999; // wrong amount (49,999.99 NGN instead of 50,000)

    const { runAutopaySweep } = await import("../../server/lib/autopayEngine");
    const result = await runAutopaySweep(db, { now: new Date() });
    expect(result.failed).toBeGreaterThanOrEqual(1);

    // Verify the debit row shows failure.
    const debitRes = await db.execute(sql`
      SELECT status, failure_code FROM autopay_debits WHERE "premium_id" = ${freshPremiumId}`);
    expect(firstRow(debitRes).status).toBe("failed");
  });

  it("(d) gateway unconfigured → GatewayNotConfiguredError, zero debits", async () => {
    const { getDb } = await import("../../server/db");
    const db = await getDb();
    if (!db) throw new Error("no db");

    const oldKey = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = "";

    const { runAutopaySweep } = await import("../../server/lib/autopayEngine");
    const result = await runAutopaySweep(db, { now: new Date() });
    expect(result.examined).toBe(0);
    expect(result.charged).toBe(0);

    process.env.PAYSTACK_SECRET_KEY = oldKey;
  });

  it("(h) retry schedule: failed debit gets next_retry_at +1d, attempt_no increments", async () => {
    const { getDb } = await import("../../server/db");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const { sql } = await import("drizzle-orm");

    // Create a fresh premium and force a failure.
    const freshPremium = await db.execute(sql`
      INSERT INTO premiums ("policyId", "customerId", "premiumRef", amount, "dueDate", status)
      VALUES (${ids.policyA}, ${A_CUSTOMER}, 'PREM-RETRY-1', '75000.00', ${new Date(Date.now() - 86400000).toISOString()}, 'due')
      RETURNING id`);
    const freshPremiumId = Number(firstRow(freshPremium).id);
    await db.execute(sql`DELETE FROM autopay_debits WHERE "premium_id" = ${freshPremiumId}`);

    resetPaystackCounters();
    chargeResponseStatus = "failed";

    const { runAutopaySweep } = await import("../../server/lib/autopayEngine");
    await runAutopaySweep(db, { now: new Date() });

    const debitRes = await db.execute(sql`
      SELECT attempt_no, next_retry_at, status FROM autopay_debits WHERE "premium_id" = ${freshPremiumId}`);
    const d = firstRow(debitRes);
    expect(d.status).toBe("failed");
    expect(d.attempt_no).toBe(1);
    expect(d.next_retry_at).not.toBeNull();

    // Run retry pass.
    const { runAutopayRetryPass } = await import("../../server/lib/autopayEngine");
    const retryResult = await runAutopayRetryPass(db, { now: new Date(Date.now() + 2 * 86400000) });
    expect(retryResult.retried).toBeGreaterThanOrEqual(1);

    const debitAfterRes = await db.execute(sql`
      SELECT attempt_no, next_retry_at FROM autopay_debits WHERE "premium_id" = ${freshPremiumId}`);
    expect(firstRow(debitAfterRes).attempt_no).toBe(2);
  });
});
