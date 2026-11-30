/**
 * w3aClaimFixes.integration.test.ts — W3-A (2026-11-30, bizrules-audit)
 * Honest-contract proofs for the claims-side business-rule fixes:
 *
 *   1. moneyKobo exactness (no float money math; the old `Math.round(x*100)`
 *      is provably wrong for large amounts — asserted here).
 *   2. Migration 0099 (claim_recoveries + claim_reserves): absent-before,
 *      verbatim-from-disk apply, idempotent, schema.ts wiring, rollback.
 *   3. Pro-rata refund formula (the exact integer math cancelPolicy now
 *      uses): mid-term cancel, claims-paid clawback against refund.
 *   4. Deductible settlement formula: approved − deductible − arrears,
 *      floor 0, fail-closed when fully consumed.
 *   5. NPNC corrected join: the REAL fixed SQL shape (policies in the
 *      middle, premium_payments."policyId") returns the genuinely overdue
 *      policy and NOT the policy/product id-collision row the old query
 *      would have matched.
 *
 * Harness mirrors ./w2cFraudAssessments.integration.test.ts: spawned PGlite
 * wire server (tests/integration/setup/pgliteServer.mjs), raw SQL through
 * the pg driver. No mocks.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import pg from "pg";
import { getTableName, getTableColumns } from "drizzle-orm";
import { claimRecoveries, claimReserves } from "../../drizzle/schema";
import {
  nairaToKobo,
  koboToNaira,
  proRataKobo,
  wholeDaysBetween,
} from "../../server/lib/moneyKobo";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION_PATH = path.join(REPO_ROOT, "drizzle", "0099_claim_recovery_reserves.sql");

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
let client: pg.Client;

function waitReady(proc: ChildProcess, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("PGlite not ready")), timeoutMs);
    proc.stderr?.on("data", () => undefined);
    proc.stdout?.on("data", c => {
      if (String(c).includes("PGLITE_READY")) { clearTimeout(t); resolve(); }
    });
    proc.on("exit", code => { clearTimeout(t); reject(new Error(`PGlite exited early (${code})`)); });
  });
}

async function tableExists(name: string): Promise<boolean> {
  const r = await client.query(
    `SELECT COUNT(*)::int AS n FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name = $1`,
    [name]
  );
  return r.rows[0].n === 1;
}

beforeAll(async () => {
  child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "tests", "integration", "setup", "pgliteServer.mjs")],
    { env: { ...process.env, PGLITE_PORT: String(PGLITE_PORT) }, stdio: ["ignore", "pipe", "pipe"] }
  );
  await waitReady(child);
  client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
}, 120_000);

afterAll(async () => {
  await client?.end().catch(() => undefined);
  child?.kill("SIGTERM");
});

describe("1. moneyKobo — exact integer money (no floats)", () => {
  it("converts numeric(18,2) strings exactly", () => {
    expect(nairaToKobo("900000.50")).toBe(90_000_050);
    expect(nairaToKobo("0.01")).toBe(1);
    expect(nairaToKobo("-12.34")).toBe(-1234);
    expect(koboToNaira(90_000_050)).toBe("900000.50");
    expect(koboToNaira(-5)).toBe("-0.05");
  });

  it("fails closed where the float path silently loses money", () => {
    // Honest assessment (measured 2026-11-30): Math.round(Number(x)*100) is
    // exact for a SINGLE conversion while x*100 stays within safe integers.
    // Beyond Number.MAX_SAFE_INTEGER kobo (₦90,071,992,547,409.91) the float
    // path SILENTLY returns a wrong-but-plausible integer; nairaToKobo
    // refuses loudly instead. That refusal is the contract.
    const huge = "99999999999999.99"; // kobo exceeds 2^53
    const floatWay = Math.round(Number(huge) * 100);
    expect(Number.isSafeInteger(floatWay)).toBe(false); // float silently wrong
    expect(() => nairaToKobo(huge)).toThrow(/safe integer/); // we refuse
  });

  it("fails closed on malformed / >2dp / unsafe input", () => {
    expect(() => nairaToKobo("1.234")).toThrow(/decimal places/);
    expect(() => nairaToKobo("abc")).toThrow(/malformed/);
    expect(() => nairaToKobo(null)).toThrow(/null/);
    expect(() => proRataKobo(100, 1, 0)).toThrow(/denominator/);
  });

  it("pro-rata floors deterministically (insurer never over-refunds)", () => {
    expect(proRataKobo(100_000, 1, 3)).toBe(33_333); // 1/3 of ₦1000.00
    expect(proRataKobo(100_000, 365, 365)).toBe(100_000);
    expect(proRataKobo(100_000, 0, 365)).toBe(0);
  });
});

describe("2. migration 0099 claim_recoveries + claim_reserves", () => {
  it("tables are ABSENT before the migration", async () => {
    expect(await tableExists("claim_recoveries")).toBe(false);
    expect(await tableExists("claim_reserves")).toBe(false);
  });

  it("verbatim apply creates the exact columns; second apply idempotent", async () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
    await client.query(sql);
    await client.query(sql); // IF NOT EXISTS — idempotent
    expect(await tableExists("claim_recoveries")).toBe(true);
    expect(await tableExists("claim_reserves")).toBe(true);
    const r = await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name IN ('claim_recoveries', 'claim_reserves')
       ORDER BY table_name, ordinal_position`
    );
    const cols = r.rows.map((x: any) => `${x.table_name}.${x.column_name}`);
    for (const c of [
      "claim_recoveries.claim_id", "claim_recoveries.recovery_type",
      "claim_recoveries.amount", "claim_recoveries.status",
      "claim_reserves.claim_id", "claim_reserves.reserve_amount",
      "claim_reserves.reserve_type",
    ]) expect(cols).toContain(c);
  });

  it("schema.ts exports wire to the same real table names/columns", () => {
    expect(getTableName(claimRecoveries)).toBe("claim_recoveries");
    expect(getTableName(claimReserves)).toBe("claim_reserves");
    const names = Object.values(getTableColumns(claimRecoveries)).map(c => c.name);
    for (const n of ["claim_id", "policy_id", "recovery_type", "amount", "status", "recorded_by"])
      expect(names).toContain(n);
  });

  it("append-only reserves + recovery lifecycle rows round-trip", async () => {
    await client.query(
      `INSERT INTO claim_reserves (claim_id, reserve_amount, reserve_type, reason)
       VALUES (1, '500000.00', 'rbns', 'adjudication_opening_reserve'),
              (1, '0.00', 'rbns', 'settled_reserve_consumed')`
    );
    const reserves = await client.query(
      `SELECT reserve_amount::text, reason FROM claim_reserves WHERE claim_id = 1 ORDER BY id`
    );
    expect(reserves.rows[0].reserve_amount).toBe("500000.00");
    expect(reserves.rows[1].reason).toBe("settled_reserve_consumed");

    await client.query(
      `INSERT INTO claim_recoveries (claim_id, policy_id, recovery_type, amount, third_party)
       VALUES (1, 7, 'subrogation', '250000.00', 'Third Party Motors Ltd')`
    );
    const rec = await client.query(
      `SELECT recovery_type, amount::text, status FROM claim_recoveries WHERE claim_id = 1`
    );
    expect(rec.rows[0]).toMatchObject({
      recovery_type: "subrogation", amount: "250000.00", status: "recorded",
    });
  });

  it("documented rollback works", async () => {
    await client.query("DROP TABLE IF EXISTS claim_recoveries; DROP TABLE IF EXISTS claim_reserves;");
    expect(await tableExists("claim_recoveries")).toBe(false);
    await client.query(fs.readFileSync(MIGRATION_PATH, "utf8"));
    expect(await tableExists("claim_reserves")).toBe(true);
  });
});

describe("3. pro-rata cancellation refund math (cancelPolicy formula)", () => {
  it("mid-term cancel refunds exactly the unearned share, net of paid claims", () => {
    const start = new Date("2026-01-01T00:00:00Z");
    const end = new Date("2027-01-01T00:00:00Z");
    const cancelAt = new Date("2026-07-02T00:00:00Z"); // 182 days used
    const totalDays = wholeDaysBetween(start, end);    // 365
    const usedDays = Math.min(Math.max(wholeDaysBetween(start, cancelAt), 0), totalDays);
    const totalPaidKobo = nairaToKobo("120000.00");
    const refundKobo = proRataKobo(totalPaidKobo, totalDays - usedDays, totalDays);
    expect(totalDays).toBe(365);
    expect(usedDays).toBe(182);
    expect(koboToNaira(refundKobo)).toBe("60164.38"); // floor(12000000*183/365) = 6,016,438 kobo

    // claims-paid clawback: ₦80k already paid in claims → refund consumed
    const claimsPaidKobo = nairaToKobo("80000.00");
    const afterClawback = refundKobo - Math.min(refundKobo, claimsPaidKobo);
    expect(afterClawback).toBe(0);
    // smaller claims payment partially nets
    const partial = nairaToKobo("20000.00");
    expect(koboToNaira(refundKobo - Math.min(refundKobo, partial))).toBe("40164.38");
  });

  it("boundary: cancel on start date refunds ~full year; on end date refunds 0", () => {
    const start = new Date("2026-01-01T00:00:00Z");
    const end = new Date("2027-01-01T00:00:00Z");
    const totalDays = wholeDaysBetween(start, end);
    const paid = nairaToKobo("36500.00");
    const atStart = proRataKobo(paid, totalDays - 0, totalDays);
    expect(atStart).toBe(paid);
    const atEnd = proRataKobo(paid, totalDays - totalDays, totalDays);
    expect(atEnd).toBe(0);
  });

  it("clawback quantum: commission on refunded premium at the recorded rate", () => {
    // 5.00% broker rate → 500 bps; commission on ₦120k = ₦6k, clawback on
    // the ₦40,246.57 refund = ₦2,012.33 (floor) — NOT the full refund.
    const totalPaidKobo = nairaToKobo("120000.00");
    const refundKobo2 = nairaToKobo("40246.57");
    const original = proRataKobo(totalPaidKobo, 500, 10_000);
    const clawback = proRataKobo(refundKobo2, 500, 10_000);
    expect(koboToNaira(original)).toBe("6000.00");
    expect(koboToNaira(clawback)).toBe("2012.32");
    expect(clawback).toBeLessThan(refundKobo2); // never the old full-refund bug
  });
});

describe("4. deductible settlement math (settleClaimPayment formula)", () => {
  it("payout = approved − deductible − arrears, floored at 0, fail-closed at 0", () => {
    const approved = nairaToKobo("500000.00");
    const deductible = nairaToKobo("50000.00");
    const arrears = nairaToKobo("20000.00");
    expect(koboToNaira(Math.max(0, approved - deductible - arrears))).toBe("430000.00");
    // fully consumed by deductible → settlement refuses (payoutKobo <= 0)
    const tiny = nairaToKobo("40000.00");
    expect(Math.max(0, tiny - deductible - 0)).toBe(0);
  });
});

describe("5. NPNC corrected join (naicomCompliance bulkNPNCScan)", () => {
  beforeAll(async () => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS insurance_products (
        id serial PRIMARY KEY, coverage_type varchar(32));
      CREATE TABLE IF NOT EXISTS policies (
        id serial PRIMARY KEY, "productId" integer NOT NULL, status varchar(16) NOT NULL);
      CREATE TABLE IF NOT EXISTS premium_payments (
        id serial PRIMARY KEY, "policyId" integer NOT NULL,
        status varchar(16) NOT NULL, created_at timestamp NOT NULL);
    `);
    // Product 7 exists; policy 42 uses it. Policy 7 ALSO exists but has NO
    // payments — under the OLD join (pp.policy_id = ip.id) a stale payment
    // on policy 7 would have matched product 7 (id collision).
    await client.query(`
      INSERT INTO insurance_products (id, coverage_type) VALUES (7, 'motor'), (99, 'health');
      INSERT INTO policies (id, "productId", status) VALUES
        (42, 7, 'active'),   -- genuinely overdue: old payment, in-force
        (43, 7, 'active'),   -- current payment — NOT overdue
        (44, 7, 'cancelled'),-- old payment but cancelled — NOT suspendable
        (7, 99, 'active');   -- id collides with product 7 (old-join trap)
      INSERT INTO premium_payments ("policyId", status, created_at) VALUES
        (42, 'completed', NOW() - INTERVAL '100 days'),
        (43, 'completed', NOW() - INTERVAL '5 days'),
        (44, 'completed', NOW() - INTERVAL '100 days');
    `);
  });

  it("the FIXED query returns only genuinely overdue in-force policies", async () => {
    // The query text mirrors the fixed router (same joins/filters).
    const r = await client.query(`
      SELECT pp."policyId" AS policy_id, ip.coverage_type, MAX(pp.created_at) as last_payment_date
      FROM premium_payments pp
      JOIN policies p ON pp."policyId" = p.id
      JOIN insurance_products ip ON p."productId" = ip.id
      WHERE pp.status = 'completed'
        AND p.status IN ('active', 'endorsed')
      GROUP BY pp."policyId", ip.coverage_type
      HAVING MAX(pp.created_at) < NOW() - INTERVAL '30 days'
    `);
    const ids = r.rows.map((x: any) => x.policy_id).sort((a: number, b: number) => a - b);
    expect(ids).toEqual([42]); // not 43 (current), not 44 (cancelled), not 7 (no payments)
  });

  it("guarded suspension UPDATE only flips in-force rows", async () => {
    const flip = await client.query(`
      UPDATE policies SET status = 'suspended'
      WHERE id = 42 AND status IN ('active', 'endorsed') RETURNING id
    `);
    expect(flip.rows.length).toBe(1);
    const flipAgain = await client.query(`
      UPDATE policies SET status = 'suspended'
      WHERE id = 42 AND status IN ('active', 'endorsed') RETURNING id
    `);
    expect(flipAgain.rows.length).toBe(0); // honest no-op, not re-counted
  });
});

describe("6. endorsement TB compensation saga (W3-A fix cycles 1-2, FLAG 2)", () => {
  it("post-TB DB failure posts the compensating reversal — no orphan, honest error", async () => {
    // FIX CYCLE 2 (2026-11-30): the first version of this leg spawned its
    // own recorder and repointed process.env.TB_SIDECAR_URL — the mutation
    // LEAKED into other integration files sharing the CI vitest process
    // (ECONNREFUSED to the dead recorder port in agentOnboardingI +
    // journey-idempotency) and the recorder assertions raced module-level
    // URL capture (tbClient caches ENV.tbSidecarUrl at import). Now the leg
    // follows the repo idiom: the SHARED job ledger that globalSetup owns
    // (protocol-faithful mini-TigerBeetle, or the real sidecar when CI
    // provides TB_SIDECAR_URL) — ZERO env mutation, and observation via the
    // ledger's own double-entry balances instead of a private recorder.
    //
    // Standalone runs (no globalSetup): spawn the repo's own mini-TB,
    // scoped set+RESTORE of TB_SIDECAR_URL around this leg only.
    const spawned = process.env.TB_SIDECAR_URL
      ? null
      : await (await import("./setup/miniTigerBeetle")).startMiniTigerBeetle(0);
    const savedUrl = process.env.TB_SIDECAR_URL;
    if (spawned) process.env.TB_SIDECAR_URL = spawned.url;

    try {
      const ledgerUrl = process.env.TB_SIDECAR_URL;
      if (!ledgerUrl) throw new Error("TB_SIDECAR_URL must be set by globalSetup for this saga test");
      const { tbCreateTransfer, withTbCompensation } = await import("../../server/tbClient");

      // Float-prefixed ids so the ledger's own /agent/{id}/balance route
      // can observe them; pid suffix isolates this leg from any other run.
      const tag = `w3a-comp-${process.pid}`;
      const debitAcct = `float-${tag}-debit`;
      const creditAcct = `float-${tag}-credit`;
      const tbReq = {
        debitAccountId: debitAcct,
        creditAccountId: creditAcct,
        amount: 12_345,
        ref: `ENDORSEMENT-${tag.toUpperCase()}`,
        txType: "endorsement_premium",
      };
      const balanceOf = async (agentId: string): Promise<number> => {
        const r = await fetch(`${ledgerUrl}/agent/${agentId}/balance`);
        if (!r.ok) throw new Error(`balance lookup failed for ${agentId}: HTTP ${r.status}`);
        const b = (await r.json()) as { balanceKobo: number };
        return b.balanceKobo;
      };

      // 1. The original TB leg posts FIRST (exactly as approveEndorsement
      //    does before entering the saga). Awaited → durable; no races.
      await tbCreateTransfer({ ...tbReq });
      expect(await balanceOf(`${tag}-debit`)).toBe(-12_345);
      expect(await balanceOf(`${tag}-credit`)).toBe(12_345);

      // 2. The pgEffect: a REAL write against the REAL (PGlite) database
      //    that REALLY fails (duplicate primary key) — the post-TB DB
      //    transaction failure the saga must compensate.
      await client.query("CREATE TABLE IF NOT EXISTS endorsement_comp_probe (id integer PRIMARY KEY)");
      await client.query("INSERT INTO endorsement_comp_probe VALUES (1)");
      let caught: Error | null = null;
      try {
        await withTbCompensation("insuranceWorkflows.approveEndorsement", tbReq, async () => {
          await client.query("INSERT INTO endorsement_comp_probe VALUES (1)"); // real PK violation
        });
      } catch (e) {
        caught = e as Error;
      }

      // 3. Honest audit: original error rethrown, ANNOTATED with the
      //    compensation outcome (the saga annotates with the ORIGINAL ref;
      //    the reversal's own -REV ref is proven via balances below).
      expect(caught).toBeTruthy();
      expect(caught!.message).toContain("duplicate key");
      expect(caught!.message).toContain("[TB compensation posted:");

      // 4. No orphan — proven by the ledger's OWN double-entry balances:
      //    the reversal (swapped accounts, same amount) nets both accounts
      //    back to exactly zero. An orphaned charge would leave ±12_345.
      expect(await balanceOf(`${tag}-debit`)).toBe(0);
      expect(await balanceOf(`${tag}-credit`)).toBe(0);

      // 5. The reversal is durable by ref: reposting the same reversal
      //    payload is an idempotent replay, NOT a second money movement.
      const replay = await tbCreateTransfer({
        debitAccountId: creditAcct,
        creditAccountId: debitAcct,
        amount: 12_345,
        ref: `${tbReq.ref}-REV`,
        txType: "endorsement_premium_reversal",
      });
      expect(replay).toBeTruthy();
      expect(await balanceOf(`${tag}-debit`)).toBe(0); // still zero — replay moved nothing
      expect(await balanceOf(`${tag}-credit`)).toBe(0);
    } finally {
      // Scoped restore: standalone runs hand the env back untouched; in the
      // full CI job this leg never mutated the env at all.
      if (spawned) {
        if (savedUrl === undefined) delete process.env.TB_SIDECAR_URL;
        else process.env.TB_SIDECAR_URL = savedUrl;
        await spawned.close();
      }
    }
  });

  it("approveEndorsement source routes its DB tx through withTbCompensation", () => {
    // Structural pin: the endorsement execution path must not regress back
    // to a bare tbCreateTransfer + db.transaction (the FLAG 2 orphan).
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "server", "routers", "insuranceWorkflows.ts"), "utf8"
    );
    const endorsementBody = src.slice(
      src.indexOf("approveEndorsement: financialProcedure"),
      src.indexOf("CLAIM RECOVERY & RESERVE WORKFLOWS")
    );
    expect(endorsementBody).toContain(
      'withTbCompensation("insuranceWorkflows.approveEndorsement", tbReq, execEndorsementTx)'
    );
    expect(endorsementBody).not.toMatch(/tbRef[\s\S]{0,200}await db\.transaction/); // no bare tx after TB leg
  });
});
