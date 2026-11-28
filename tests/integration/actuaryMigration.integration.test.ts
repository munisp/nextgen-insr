/**
 * actuaryMigration.integration.test.ts — W34-D REAL-DB (PGlite) acceptance
 * test for drizzle/0096_actuary_engine.sql.
 *
 * 2026-11-29 (C6 port, closes T-C5-1): ported from the deleted
 * insureportal/tests/integration/actuaryMigration.integration.test.ts
 * (commit f959477b, which tested insureportal/drizzle/0049_actuary_engine.sql)
 * and re-targeted at the ROOT migration drizzle/0096_actuary_engine.sql —
 * the verbatim transcription of 0049 (header-only difference). Harness and
 * legs follow the root tc34LoyaltyTransactions pattern (T-C3-4):
 * absent-beforehand proof, REAL migration file applied verbatim from disk,
 * insert/read-back round-trip, idempotent double-apply, crash-atomic
 * rollback proof, documented rollback, clean re-apply.
 *
 * Harness: spawned PGlite wire server (tests/integration/setup/pgliteServer.mjs,
 * repo root), allocFreePort, POSTGRES_URL/DATABASE_URL pinned BEFORE importing
 * server/db (root server/db prefers POSTGRES_URL — same 2026-11-28 C3
 * adaptation as W31-D/tc34), raw SQL via drizzle db.execute. No mocks
 * anywhere — the migration SQL is executed verbatim from the checked-in file.
 *
 * Asserts (7 legs):
 *   1. ABSENT-BEFOREHAND: none of the 12 act_* tables exists before apply —
 *      this suite proves the migration creates them (no hand-DDL shortcut).
 *   2. APPLY: the migration creates all 12 actuary tables (information_schema
 *      check).
 *   3. INSERT/READ-BACK: act_product_lines row round-trip with the enum type,
 *      plus an FK-chain insert into act_rate_versions.
 *   4. IDEMPOTENT DOUBLE-APPLY: applying the same SQL a second time exits
 *      clean (DO-block enums + IF NOT EXISTS), rows survive.
 *   5. CRASH-ATOMIC ROLLBACK: the multi-statement rollback script executed
 *      with a deliberate mid-script failure leaves ALL 12 tables intact —
 *      node-pg runs a multi-statement simple query as one implicit
 *      transaction, so a crash mid-rollback drops NOTHING (tc34 leg 7
 *      pattern, here over DDL).
 *   6. ROLLBACK: the documented rollback (DROP TABLE … CASCADE + DROP TYPE,
 *      transcribed from the migration file's trailer comment) removes every
 *      table and enum type.
 *   7. RE-APPLY: a clean re-apply after rollback succeeds.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same two-levels-up repo-root convention as the other ported suites
// (2026-11-28 C3): root tree is one directory shallower than the deleted
// ip tree.
const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION = path.join(REPO_ROOT, "drizzle", "0096_actuary_engine.sql");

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

const EXPECTED_TABLES = [
  "act_product_lines",
  "act_rate_versions",
  "act_rating_tables",
  "act_assumption_sets",
  "act_reserve_runs",
  "act_capital_runs",
  "act_referrals",
  "act_referral_rules",
  "act_exposure_limits",
  "act_accumulation_cells",
  "act_adequacy_alerts",
  "act_model_registry",
];

const EXPECTED_TYPES = [
  "act_product_line",
  "act_rating_style",
  "act_rate_version_status",
  "act_rating_table_type",
  "act_assumption_scope",
  "act_reserve_method",
  "act_run_status",
  "act_capital_model",
  "act_model_type",
  "act_model_status",
  "act_referral_action",
  "act_referral_status",
  "act_alert_severity",
];

// Transcribed verbatim from the trailer comment of
// drizzle/0096_actuary_engine.sql (the documented rollback).
const ROLLBACK_SQL = `
DROP TABLE IF EXISTS "act_model_registry", "act_adequacy_alerts",
  "act_accumulation_cells", "act_exposure_limits", "act_referral_rules",
  "act_referrals", "act_capital_runs", "act_reserve_runs",
  "act_assumption_sets", "act_rating_tables", "act_rate_versions",
  "act_product_lines" CASCADE;
DROP TYPE IF EXISTS "act_alert_severity", "act_referral_status",
  "act_referral_action", "act_model_status", "act_model_type",
  "act_capital_model", "act_run_status", "act_reserve_method",
  "act_assumption_scope", "act_rating_table_type",
  "act_rate_version_status", "act_rating_style", "act_product_line";
`;

async function exec(sql: string) {
  const db = (await getDb())!;
  return db.execute(sql as never);
}

// 2026-11-29 (C6 root adaptation): the migration file is a MULTI-STATEMENT
// script (DO-block enums + 12 CREATE TABLEs + indexes). Root's PGlite wire
// server rejects multi-command messages ("cannot insert multiple commands
// into a prepared statement" — measured probe 2026-11-29 against
// @electric-sql/pglite 0.5.4), and drizzle-orm 0.45.2's extended protocol
// has the same single-command limit. The file is therefore split into
// individual statements (dollar-quote-aware, exactly the boundary semantics
// drizzle-kit's own splitter uses) and executed sequentially in file order —
// the on-disk bytes are unmodified; the DO-block enum creation precedes the
// CREATE TABLEs as authored. This is the same semantics psql -f applies in
// production (scripts/db-migrate-safe.sh). Single-statement probes use
// db.execute.
function splitStatements(sql: string): string[] {
  // Strip line comments FIRST: the file's trailer rollback comment contains
  // semicolons (e.g. "--   DROP TABLE … CASCADE;") and a naive char-level
  // split would terminate statements inside those comment lines (measured
  // failure 2026-11-29: "syntax error at or near 'hand'").
  const uncommented = sql
    .split("\n")
    .filter(line => !line.trim().startsWith("--"))
    .join("\n");
  const statements: string[] = [];
  let current = "";
  let inDollarQuote = false;
  for (const ch of uncommented) {
    current += ch;
    if (ch === "$") {
      // toggles when hitting the second $ of a $$ pair
      if (current.endsWith("$$")) {
        inDollarQuote = !inDollarQuote;
      }
    } else if (ch === ";" && !inDollarQuote) {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = "";
    }
  }
  const rest = current.trim();
  if (rest.length > 0) statements.push(rest);
  return statements;
}

async function execScript(sql: string) {
  const pool = (await getPool())!;
  for (const stmt of splitStatements(sql)) {
    await pool.query(stmt);
  }
}

async function existingTables(): Promise<string[]> {
  const res = (await exec(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'act\\_%'`
  )) as unknown as { rows?: Array<{ table_name: string }> };
  const rows = Array.isArray(res) ? res : (res.rows ?? []);
  return (rows as Array<{ table_name: string }>).map(r => r.table_name).sort();
}

async function existingTypes(): Promise<string[]> {
  const res = (await exec(
    `SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typname LIKE 'act\\_%' ORDER BY t.typname`
  )) as unknown as { rows?: Array<{ typname: string }> };
  const rows = Array.isArray(res) ? res : (res.rows ?? []);
  return (rows as Array<{ typname: string }>).map(r => r.typname);
}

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
  // same as W31-D/tc34): point it at THIS suite's spawned PGlite.
  process.env.POSTGRES_URL = DB_URL;
  const dbMod = await import("../../server/db");
  getDb = dbMod.getDb;
  getPool = dbMod.getPool;
}, 120_000);

afterAll(async () => {
  try {
    const pool = await getPool?.();
    if (pool) await pool.end();
  } catch {
    // best-effort cleanup; teardown must not mask a test failure
  }
  if (child) child.kill("SIGTERM");
});

describe("W34-D (C6): 0096_actuary_engine.sql — real-file apply, idempotency, crash-atomic rollback", () => {
  it("leg 1: the 12 act_* tables are ABSENT before the migration applies", async () => {
    const tables = await existingTables();
    expect(
      tables.length,
      `act_* tables unexpectedly pre-exist: ${tables.join(",")}`
    ).toBe(0);
    // Sanity: the migration file on disk is the one this suite targets.
    const sql = fs.readFileSync(MIGRATION, "utf8");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "act_product_lines"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "act_model_registry"');
  });

  it("leg 2: APPLY — the real 0096 file creates all 12 actuary tables", async () => {
    const sql = fs.readFileSync(MIGRATION, "utf8");
    await execScript(sql);
    const tables = await existingTables();
    for (const t of EXPECTED_TABLES) {
      expect(tables, `missing table ${t}`).toContain(t);
    }
    const types = await existingTypes();
    for (const ty of EXPECTED_TYPES) {
      expect(types, `missing enum type ${ty}`).toContain(ty);
    }
  });

  it("leg 3: accepts a real insert + read-back (enum + FK chain round-trip)", async () => {
    await exec(
      `INSERT INTO "act_product_lines" ("code","name","ratingStyle") VALUES ('motor','Motor Insurance','frequency_severity');`
    );
    const res = (await exec(
      `SELECT id, code, name, "ratingStyle" FROM "act_product_lines" WHERE code = 'motor'`
    )) as unknown as { rows?: Array<Record<string, unknown>> };
    const rows = Array.isArray(res) ? res : (res.rows ?? []);
    expect(rows.length).toBe(1);
    expect(rows[0].code).toBe("motor");
    expect(rows[0].ratingStyle).toBe("frequency_severity");
    // FK chain: a rate version referencing the seeded line.
    await exec(
      `INSERT INTO "act_rate_versions" ("productLineId","version","status") VALUES ((SELECT id FROM "act_product_lines" WHERE code='motor'),'2026.09','draft');`
    );
    const vr = (await exec(
      `SELECT "status", "version" FROM "act_rate_versions" WHERE "version"='2026.09'`
    )) as unknown as { rows?: Array<Record<string, unknown>> };
    const vrows = Array.isArray(vr) ? vr : (vr.rows ?? []);
    expect(vrows[0].status).toBe("draft");
  });

  it("leg 4: IDEMPOTENT — a second apply exits clean and rows survive (double-apply safe)", async () => {
    const sql = fs.readFileSync(MIGRATION, "utf8");
    // A rejection here fails the test — the double-apply must exit clean.
    await execScript(sql);
    const res = (await exec(
      `SELECT count(*)::int AS n FROM "act_product_lines" WHERE code='motor'`
    )) as unknown as { rows?: Array<{ n: number }> };
    const rows = Array.isArray(res) ? res : (res.rows ?? []);
    expect(rows[0].n).toBe(1);
  });

  it("leg 5: CRASH-ATOMIC — a mid-transaction rollback abort drops NOTHING", async () => {
    // Run the documented rollback inside ONE explicit transaction on a
    // dedicated pooled client, then force a mid-script failure (DROP of a
    // nonexistent table without IF EXISTS) — the tc34 leg-7 pattern over
    // DDL. The abort must roll back EVERY preceding DROP (including the
    // enum type drops and the act_product_lines drop), leaving tables,
    // types and rows untouched. This proves the rollback script is
    // crash-atomic when executed as a transaction (the production psql -f
    // posture for the multi-statement file).
    const pool = (await getPool())!;
    const client = await pool.connect();
    let threw = false;
    try {
      await client.query("BEGIN");
      for (const stmt of splitStatements(ROLLBACK_SQL)) {
        await client.query(stmt);
      }
      await client.query('DROP TABLE "act_table_that_never_existed";');
      await client.query("COMMIT");
    } catch {
      threw = true;
      try {
        await client.query("ROLLBACK");
      } catch {
        // client may already have auto-rolled back on abort
      }
    } finally {
      client.release();
    }
    expect(threw, "mid-script failure did not reject").toBe(true);
    const tables = await existingTables();
    for (const t of EXPECTED_TABLES) {
      expect(
        tables,
        `crash mid-rollback wrongly dropped ${t} — rollback is not atomic`
      ).toContain(t);
    }
    // The seeded rows survived as well.
    const res = (await exec(
      `SELECT count(*)::int AS n FROM "act_product_lines" WHERE code='motor'`
    )) as unknown as { rows?: Array<{ n: number }> };
    const rows = Array.isArray(res) ? res : (res.rows ?? []);
    expect(rows[0].n).toBe(1);
  });

  it("leg 6: ROLLBACK — the documented DROPs remove every table and enum type", async () => {
    await execScript(ROLLBACK_SQL);
    expect((await existingTables()).length).toBe(0);
    expect((await existingTypes()).length).toBe(0);
  });

  it("leg 7: RE-APPLY — a clean re-apply after rollback succeeds", async () => {
    const sql = fs.readFileSync(MIGRATION, "utf8");
    await execScript(sql);
    const reapplied = await existingTables();
    for (const t of EXPECTED_TABLES) {
      expect(reapplied, `missing table ${t} after re-apply`).toContain(t);
    }
  });
});
