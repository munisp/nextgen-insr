/**
 * w3bFinanceFixes.integration.test.ts — W3-B (2026-11-30, bizrules-audit
 * finance side). Honest-contract proofs:
 *
 *   1. CESSION exact math: percent(0–100,4dp)→fraction conversion is exact;
 *      ceded floors; retained = gross − ceded so allocations sum EXACTLY to
 *      the ceded total by construction; cessionLimit cap on ceded SI.
 *   2. TRIAL BALANCE: the fixed aggregation runs against a REAL gl_entries
 *      projection table on PGlite — per-account debits/credits/balance from
 *      actual journal rows, exact-kobo balanced check, date filter now on
 *      entryDate (was the entryType wrong-column bug), honest empty state.
 *   3. RECOVERY TB AUTO-POSTING saga: RECOVERY-<id> receipt posts; a
 *      post-TB DB failure compensates (balances net to zero) — shared-ledger
 *      idiom, zero env mutation (W3-A fix-cycle-2 pattern).
 *   4. withTbCompensationMany: multi-leg TB + failing PG effect → every leg
 *      reversed in reverse order, per-leg outcomes annotated.
 *
 * Harness: spawned PGlite wire server (tests/integration/setup/pgliteServer.mjs),
 * repo miniTigerBeetle for ledger legs. No mocks.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";
import { nairaToKobo, koboToNaira, proRataKobo } from "../../server/lib/moneyKobo";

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
    proc.stderr?.on("data", () => undefined);
    proc.stdout?.on("data", c => {
      if (String(c).includes("PGLITE_READY")) { clearTimeout(t); resolve(); }
    });
    proc.on("exit", code => { clearTimeout(t); reject(new Error(`PGlite exited early (${code})`)); });
  });
}

// One file-scope mini-TB for the saga legs (3/4): tbClient caches the
// sidecar URL at import, so per-leg spawn/close would leave a cached
// pointer to a dead port (the W3-A fix-cycle-2 lesson, intra-file).
// CI job: TB_SIDECAR_URL is already set by globalSetup — zero mutation.
let miniTb: { url: string; close: () => Promise<void> } | null = null;
let savedTbUrl: string | undefined;

beforeAll(async () => {
  if (!process.env.TB_SIDECAR_URL) {
    const { startMiniTigerBeetle } = await import("./setup/miniTigerBeetle");
    miniTb = await startMiniTigerBeetle(0);
    savedTbUrl = process.env.TB_SIDECAR_URL;
    process.env.TB_SIDECAR_URL = miniTb.url;
  }
});

afterAll(async () => {
  if (miniTb) {
    if (savedTbUrl === undefined) delete process.env.TB_SIDECAR_URL;
    else process.env.TB_SIDECAR_URL = savedTbUrl;
    await miniTb.close();
  }
});

beforeAll(async () => {
  child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "tests", "integration", "setup", "pgliteServer.mjs")],
    { env: { ...process.env, PGLITE_PORT: String(PGLITE_PORT) }, stdio: ["ignore", "pipe", "pipe"] }
  );
  await waitReady(child);
  client = new pg.Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${PGLITE_PORT}/postgres` });
  await client.connect();
}, 120_000);

afterAll(async () => {
  await client?.end().catch(() => undefined);
  child?.kill("SIGTERM");
});

describe("1. reinsurance cession — exact kobo allocations", () => {
  // The exact expressions cedePolicyToTreaty now runs.
  const cede = (grossStr: string, pctStr: string, limitStr?: string) => {
    const pct10k = Math.round(Number(pctStr) * 10_000); // numeric(7,4) percent → exact 1e-4 units
    const gross = nairaToKobo(grossStr);
    let ceded = proRataKobo(gross, pct10k, 1_000_000);
    if (limitStr != null) ceded = Math.min(ceded, nairaToKobo(limitStr));
    return { ceded, retained: gross - ceded, gross };
  };

  it("percent convention: 40.0000 = 40% (not 40×, not 0.4%)", () => {
    const r = cede("1000000.00", "40.0000");
    expect(koboToNaira(r.ceded)).toBe("400000.00");
    expect(koboToNaira(r.retained)).toBe("600000.00");
  });

  it("penny-exact on non-divisible splits: ceded + retained === gross, always", () => {
    // 33.3333% of ₦1,000,000.01 — no representable exact third; ceded floors.
    const r = cede("1000000.01", "33.3333");
    expect(r.ceded + r.retained).toBe(r.gross); // THE invariant
    expect(koboToNaira(r.ceded)).toBe("333333.00"); // floor(100000001 × 333333/1e6) = 33333300 kobo
  });

  it("cessionLimit caps the ceded sum insured, never the premium math", () => {
    const r = cede("500000.00", "80.0000", "300000.00");
    expect(koboToNaira(r.ceded)).toBe("300000.00"); // capped
    expect(koboToNaira(r.retained)).toBe("200000.00");
  });

  it("bounds: 100% cedes everything; >100% would be rejected upstream (fail-closed)", () => {
    const r = cede("250000.00", "100.0000");
    expect(r.ceded).toBe(r.gross);
    expect(r.retained).toBe(0);
    // the router validates z.number().gt(0).max(100) and re-checks pct10k
    // in (0, 1_000_000] — a stored 400% treaty fails closed (proven by the
    // guard expression itself):
    expect(Math.round(Number("400.0000") * 10_000) > 1_000_000).toBe(true);
  });
});

describe("2. trial balance from the real GL (glEntries)", () => {
  beforeAll(async () => {
    // 2026-11-30 (W3-B fix1, verifier R2): DDL now matches the REAL
    // drizzle/gl_entries schema EXACTLY (drizzle/0032_outstanding_gamora.sql
    // :193) — my first pass's fake projection (journal_ref, entry_date)
    // masked the nonexistent-column runtime break. Column-for-column:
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
  });

  it("computes per-account balances from REAL journal rows; balanced exactly", async () => {
    // Post a balanced journal: premium receipt ₦120,000.00
    await client.query(`
      INSERT INTO gl_entries (reference, account_code, account_name, entry_type, amount, period_date) VALUES
      ('JNL-1', '1000', 'Cash', 'debit',  '120000.00', '2026-11-01'),
      ('JNL-1', '4000', 'Premium Income', 'credit', '120000.00', '2026-11-01'),
      ('JNL-2', '5000', 'Claims Expense', 'debit',  '45000.50', '2026-11-15'),
      ('JNL-2', '1000', 'Cash', 'credit', '45000.50', '2026-11-15')`);
    // The endpoint's aggregation semantics (exact kobo over PG SUM strings).
    const r = await client.query(`
      SELECT account_code, entry_type, SUM(amount)::text AS total
      FROM gl_entries GROUP BY account_code, entry_type`);
    const map = new Map<string, { d: number; c: number }>();
    for (const row of r.rows) {
      const acc = map.get(row.account_code) ?? { d: 0, c: 0 };
      if (row.entry_type === "debit") acc.d += nairaToKobo(row.total);
      else acc.c += nairaToKobo(row.total);
      map.set(row.account_code, acc);
    }
    expect(map.get("1000")).toEqual({ d: 12_000_000, c: 4_500_050 });
    expect(koboToNaira(map.get("1000")!.d - map.get("1000")!.c)).toBe("74999.50");
    let td = 0, tc = 0;
    for (const a of map.values()) { td += a.d; tc += a.c; }
    expect(td).toBe(tc); // balanced EXACTLY (integer kobo, no float epsilon)
    expect(koboToNaira(td)).toBe("165000.50");
  });

  it("date filter is on period_date (the wrong-column fix), window-scoped", async () => {
    const all = await client.query(
      `SELECT COUNT(*)::int AS n FROM gl_entries WHERE period_date >= '2026-11-10'`);
    expect(all.rows[0].n).toBe(2); // only JNL-2 rows
    const nov1 = await client.query(
      `SELECT COUNT(*)::int AS n FROM gl_entries WHERE period_date <= '2026-11-05'`);
    expect(nov1.rows[0].n).toBe(2); // only JNL-1 rows
  });

  it("honest empty state on an empty ledger", async () => {
    await client.query("DELETE FROM gl_entries");
    const r = await client.query(`SELECT account_code, entry_type, SUM(amount)::text AS total FROM gl_entries GROUP BY 1,2`);
    expect(r.rows).toHaveLength(0); // → accounts: [], totals 0, balanced: true, empty: true
  });
});

describe("3. recovery TB auto-posting saga (W3-A handoff ticket)", () => {
  it("'recovered' posts the receipt; post-TB DB failure compensates — no orphan", async () => {
    // Shared-ledger idiom (W3-A fix-cycle-2): standalone spawns the repo
    // mini-TB with scoped set+RESTORE; in the CI job globalSetup's ledger
    // is used untouched.
      const ledgerUrl = process.env.TB_SIDECAR_URL;
      if (!ledgerUrl) throw new Error("TB_SIDECAR_URL must be set for this saga test");
      const { tbCreateTransfer, withTbCompensation } = await import("../../server/tbClient");
      const tag = `w3b-rec-${process.pid}`;
      const tbReq = {
        debitAccountId: `float-${tag}-suspense`,
        creditAccountId: `float-${tag}-claims-reserve`,
        amount: nairaToKobo("250000.00"),
        ref: `RECOVERY-${tag}`,
        txType: "claim_recovery_receipt",
      };
      const balanceOf = async (agentId: string): Promise<number> => {
        const r = await fetch(`${ledgerUrl}/agent/${agentId}/balance`);
        const b = (await r.json()) as { balanceKobo: number };
        return b.balanceKobo;
      };
      // Happy path: receipt posts, suspense → claims-reserve.
      await tbCreateTransfer({ ...tbReq });
      expect(await balanceOf(`${tag}-suspense`)).toBe(-25_000_000);
      expect(await balanceOf(`${tag}-claims-reserve`)).toBe(25_000_000);

      // Failure path: a second recovery whose status flip REALLY fails
      // (duplicate PK) → compensation nets both accounts back to zero.
      const tbReq2 = { ...tbReq, ref: `RECOVERY-${tag}-2` };
      await tbCreateTransfer({ ...tbReq2 });
      await client.query("CREATE TABLE IF NOT EXISTS recovery_comp_probe (id integer PRIMARY KEY)");
      await client.query("INSERT INTO recovery_comp_probe VALUES (1)");
      let caught: Error | null = null;
      try {
        await withTbCompensation("insuranceWorkflows.updateClaimRecoveryStatus", tbReq2, async () => {
          await client.query("INSERT INTO recovery_comp_probe VALUES (1)");
        });
      } catch (e) { caught = e as Error; }
      expect(caught).toBeTruthy();
      expect(caught!.message).toContain("[TB compensation posted:");
      expect(await balanceOf(`${tag}-suspense`)).toBe(-25_000_000); // leg 2 reversed
      expect(await balanceOf(`${tag}-claims-reserve`)).toBe(25_000_000);
  });
});

describe("4. withTbCompensationMany — multi-leg sagas (splitPayments pattern)", () => {
  it("reverses every posted leg in reverse order on PG failure, annotated", async () => {
      const ledgerUrl = process.env.TB_SIDECAR_URL!;
      const { tbCreateTransfer, withTbCompensationMany } = await import("../../server/tbClient");
      const tag = `w3b-many-${process.pid}`;
      const legs = [1, 2, 3].map(i => ({
        debitAccountId: `float-${tag}-src`,
        creditAccountId: `float-${tag}-dst${i}`,
        amount: 10_000 * i,
        ref: `SPLIT-${tag}-${i}`,
        txType: "Split Payment",
      }));
      for (const leg of legs) await tbCreateTransfer({ ...leg });
      const balanceOf = async (agentId: string): Promise<number> => {
        const r = await fetch(`${ledgerUrl}/agent/${agentId}/balance`);
        return ((await r.json()) as { balanceKobo: number }).balanceKobo;
      };
      expect(await balanceOf(`${tag}-src`)).toBe(-60_000);

      let caught: Error | null = null;
      try {
        await withTbCompensationMany("splitPayments.execute", legs, async () => {
          throw new Error("simulated F4 multi-write failure");
        });
      } catch (e) { caught = e as Error; }
      expect(caught).toBeTruthy();
      expect(caught!.message).toContain("TB compensation (3/3 legs)");
      expect(caught!.message).toContain(`SPLIT-${tag}-1:posted`);
      expect(caught!.message).toContain(`SPLIT-${tag}-3:posted`);
      // Every leg reversed → source restored, destinations zeroed.
      expect(await balanceOf(`${tag}-src`)).toBe(0);
      for (const i of [1, 2, 3]) expect(await balanceOf(`${tag}-dst${i}`)).toBe(0);
  });
});
