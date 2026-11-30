/**
 * w4aGlBridge.integration.test.ts — 2026-11-30 (W4-A items 1/2).
 *
 *   1. TB→GL BRIDGE: enqueueGlPosting → drainGlOutbox posts a BALANCED
 *      double-entry journal into gl_entries from the REAL gl_bridge_map
 *      seed (migration 0100, read from disk), idempotent on tbRef,
 *      fail-closed 'dead' on unmapped class. DDL = the real migration SQL
 *      (0032 gl_entries projection + 0100 verbatim).
 *   2. COMMISSION BUILDER (item 1): buildCommissionCreditRequest produces
 *      exact integer kobo (no float drift) and the saga fields the
 *      restructured approvePayout needs.
 *
 * Harness: spawned PGlite wire server + real migration SQL from disk.
 * No mocks.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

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
let child: ChildProcess;
let client: pg.Client;

function waitReady(proc: ChildProcess, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("PGlite not ready")), timeoutMs);
    proc.stdout?.on("data", c => {
      if (String(c).includes("PGLITE_READY")) { clearTimeout(t); resolve(); }
    });
    proc.on("exit", code => { clearTimeout(t); reject(new Error(`PGlite exited early (${code})`)); });
  });
}

beforeAll(async () => {
  child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "tests", "integration", "setup", "pgliteServer.mjs")],
    { env: { ...process.env, PGLITE_PORT: String(PGLITE_PORT) }, stdio: ["ignore", "pipe", "pipe"] }
  );
  await waitReady(child);
  client = new pg.Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${PGLITE_PORT}/postgres` });
  await client.connect();

  // REAL migration SQL from disk — 0100 (bridge tables + seed), verbatim.
  const m0100 = fs.readFileSync(path.join(REPO_ROOT, "drizzle", "0100_gl_bridge.sql"), "utf8");
  for (const stmt of m0100.split("--> statement-breakpoint")) {
    const sqlText = stmt.trim();
    if (sqlText) await client.query(sqlText);
  }
  // gl_entries: real schema columns (0032_outstanding_gamora.sql:193).
  await client.query(`
    CREATE TABLE IF NOT EXISTS gl_entries (
      id serial PRIMARY KEY NOT NULL,
      account_code text NOT NULL,
      account_name text NOT NULL,
      entry_type text NOT NULL,
      amount numeric(15,2) NOT NULL,
      currency text NOT NULL DEFAULT 'NGN',
      reference text NOT NULL,
      description text,
      period_date timestamp NOT NULL,
      posted_by integer,
      is_reversed boolean NOT NULL DEFAULT false,
      reversal_ref text,
      created_at timestamp DEFAULT now()
    )`);
}, 120_000);

afterAll(async () => {
  await client?.end().catch(() => undefined);
  child?.kill("SIGTERM");
});

async function drizzleOnClient() {
  // Drizzle over the raw pg client — the real bridge code path.
  const { drizzle } = await import("drizzle-orm/node-postgres");
  return drizzle(client as any);
}

describe("1. TB→GL bridge (migration 0100 real SQL)", () => {
  it("seed: the five launch classes are mapped (DATA, not literals)", async () => {
    const r = await client.query("SELECT transfer_class FROM gl_bridge_map ORDER BY 1");
    expect(r.rows.map(x => x.transfer_class)).toEqual([
      "claim_payout", "commission_payout", "premium_receipt", "recovery_receipt", "refund_payout",
    ]);
  });

  it("enqueue → drain posts a BALANCED journal; idempotent on tbRef", async () => {
    const db = await drizzleOnClient();
    const { enqueueGlPosting, drainGlOutbox } = await import("../../server/lib/glBridge");
    await db.transaction(async (tx: any) => {
      await enqueueGlPosting(tx, {
        tbRef: "RECOVERY-TEST-1",
        transferClass: "recovery_receipt",
        amountKobo: 25_000_000,
        memo: "test recovery",
      });
    });
    // Replay the same intent (the idempotency contract — ON CONFLICT DO NOTHING):
    await db.transaction(async (tx: any) => {
      await enqueueGlPosting(tx, {
        tbRef: "RECOVERY-TEST-1",
        transferClass: "recovery_receipt",
        amountKobo: 25_000_000,
      });
    });
    let r = await client.query("SELECT COUNT(*)::int AS n FROM gl_posting_outbox WHERE tb_ref='RECOVERY-TEST-1'");
    expect(r.rows[0].n).toBe(1); // deduped

    const res = await drainGlOutbox(db);
    expect(res.posted).toBe(1);
    expect(res.retried).toBe(0);

    const j = await client.query(
      "SELECT account_code, entry_type, amount::text FROM gl_entries WHERE reference='GLJ-RECOVERY-TEST-1' ORDER BY entry_type DESC"
    );
    expect(j.rows).toHaveLength(2);
    expect(j.rows[0]).toEqual({ account_code: "1000", entry_type: "debit", amount: "250000.00" });
    expect(j.rows[1]).toEqual({ account_code: "5002", entry_type: "credit", amount: "250000.00" });
    // Balanced by construction: same amount both legs, exact decimal.
    const ob = await client.query("SELECT status, journal_ref FROM gl_posting_outbox WHERE tb_ref='RECOVERY-TEST-1'");
    expect(ob.rows[0]).toEqual({ status: "posted", journal_ref: "GLJ-RECOVERY-TEST-1" });
  });

  it("unmapped class fails CLOSED → dead with the reason (no fallback literals)", async () => {
    const db = await drizzleOnClient();
    const { enqueueGlPosting, drainGlOutbox } = await import("../../server/lib/glBridge");
    await db.transaction(async (tx: any) => {
      await enqueueGlPosting(tx, {
        tbRef: "UNMAPPED-TEST-1",
        transferClass: "insurance_float_accrual", // ticketed, not yet mapped
        amountKobo: 100,
      });
    });
    const res = await drainGlOutbox(db);
    expect(res.dead).toBe(1);
    const r = await client.query("SELECT status, last_error FROM gl_posting_outbox WHERE tb_ref='UNMAPPED-TEST-1'");
    expect(r.rows[0].status).toBe("dead");
    expect(r.rows[0].last_error).toContain("unmapped transfer class");
    const j = await client.query("SELECT COUNT(*)::int AS n FROM gl_entries WHERE reference='GLJ-UNMAPPED-TEST-1'");
    expect(j.rows[0].n).toBe(0); // nothing posted
  });

  it("journal failure retries then recovers (honest dead-letter path)", async () => {
    // 2026-11-30 (W4-A closeout): failure injection is a DETERMINISTIC
    // numeric overflow — amount_kobo 1e17 → koboToNaira = 1e15 naira,
    // which exceeds gl_entries.amount numeric(15,2) so the journal insert
    // fails for a REAL data reason. (The first version renamed gl_entries
    // via DDL; that was fragile under PGlite memory pressure in the
    // 62-file full job and flaked — DDL injection removed, dated.)
    const db = await drizzleOnClient();
    const { drainGlOutbox } = await import("../../server/lib/glBridge");
    await client.query(
      `INSERT INTO gl_posting_outbox (tb_ref, transfer_class, amount_kobo) VALUES ('RETRY-TEST-1', 'premium_receipt', 100000000000000000)`
    );
    let res = await drainGlOutbox(db);
    expect(res.retried).toBe(1);
    let r = await client.query("SELECT status, attempts FROM gl_posting_outbox WHERE tb_ref='RETRY-TEST-1'");
    expect(r.rows[0]).toEqual({ status: "pending", attempts: 1 });
    expect(res.posted).toBe(0);
    // Heal the DATA (realistic recovery: fix the bad amount) → retry posts:
    await client.query("UPDATE gl_posting_outbox SET amount_kobo = 500 WHERE tb_ref='RETRY-TEST-1'");
    res = await drainGlOutbox(db);
    expect(res.posted).toBe(1);
    r = await client.query("SELECT status FROM gl_posting_outbox WHERE tb_ref='RETRY-TEST-1'");
    expect(r.rows[0].status).toBe("posted");
    const j = await client.query("SELECT amount::text FROM gl_entries WHERE reference='GLJ-RETRY-TEST-1' AND entry_type='debit'");
    expect(j.rows[0].amount).toBe("5.00");
  });
});

describe("2. commission builder (item 1 restructuring)", () => {
  it("buildCommissionCreditRequest: exact kobo + saga-shaped request", async () => {
    const { buildCommissionCreditRequest } = await import("../../server/middleware/commissionMiddleware");
    const req = buildCommissionCreditRequest({
      transactionId: 0,
      transactionRef: "PO-42",
      agentId: 7,
      amount: 1234.56,
      entryType: "direct",
      hierarchyLevel: 0,
    });
    expect(req.amount).toBe(123_456); // exact kobo, integer
    expect(req.ref).toBe("PO-42");
    expect(req.debitAccountId).toBe("platform-commission-pool");
    expect(req.creditAccountId).toBe("agent-commission-7");
    expect(req.txType).toBe("commission_credit");
  });

  it("no float drift on boundary values (was Math.round(x*100))", async () => {
    const { buildCommissionCreditRequest } = await import("../../server/middleware/commissionMiddleware");
    // 0.07-class floats: Math.round(0.07*100) paths drift on compound sums;
    // nairaToKobo parses the decimal exactly.
    const req = buildCommissionCreditRequest({
      transactionId: 0, transactionRef: "PO-1", agentId: 1,
      amount: 0.07, entryType: "direct", hierarchyLevel: 0,
    });
    expect(req.amount).toBe(7);
  });
});
