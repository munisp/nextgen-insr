/**
 * w2cFraudAssessments.integration.test.ts — T-W2A/W2-C (2026-11-30)
 * REAL-DB (PGlite wire server) proof for the fraud_assessments ledger
 * (ml-audit §11 item 5, migration drizzle/0098_fraud_assessments.sql):
 *
 *   ROOT CAUSE under test: the ai-ml-platform continuous-training pipeline
 *   has queried a `fraud_assessments` table since it was written
 *   (ai-ml-platform/continuous_training/data_ingestion.py
 *   ingest_fraud_signals), but no migration ever created it — every live
 *   fraud-signal read failed 42P01 and every training batch fell back to
 *   the synthetic lakehouse feature store.
 *
 *   Legs:
 *     1. ABSENT-BEFOREHAND: this database starts without the table.
 *     2. APPLY: the real migration file — read from disk and executed
 *        verbatim — creates the table with exactly the columns the CT
 *        reader and the scoreClaim writer use.
 *     3. IDEMPOTENT: a second verbatim apply succeeds (IF NOT EXISTS).
 *     4. WIRING: drizzle/schema.ts exports fraudAssessments whose real
 *        table name is `fraud_assessments` (the same object
 *        server/routers/mlScoringService.ts inserts into) — if the schema
 *        export and the migration drift apart, this fails loudly.
 *     5. WRITE PATH SHAPE: a row in exactly the shape the
 *        mlScoringService.scoreClaim write persists (claim_id, policy_id,
 *        score, risk_band, model_version, features jsonb) round-trips with
 *        values intact; created_at defaults to a real timestamp.
 *     6. ROLLBACK: the documented rollback (DROP TABLE IF EXISTS) removes
 *        the table; a clean re-apply works.
 *
 * Harness mirrors ./tc34LoyaltyTransactions.integration.test.ts (C4a):
 * spawned PGlite wire server (tests/integration/setup/pgliteServer.mjs),
 * allocFreePort, raw SQL through the pg driver. No mocks.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import pg from "pg";
import { getTableName, getTableColumns } from "drizzle-orm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  "drizzle",
  "0098_fraud_assessments.sql"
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
let client: pg.Client;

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

describe("migration 0098 fraud_assessments (W2-C, ml-audit §11 item 5)", () => {
  it("leg 1: table is ABSENT before the migration", async () => {
    expect(await tableExists("fraud_assessments")).toBe(false);
  });

  it("leg 2: verbatim apply creates the exact CT/writer columns", async () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
    await client.query(sql); // verbatim from disk — never hand-created
    expect(await tableExists("fraud_assessments")).toBe(true);
    const r = await client.query(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'fraud_assessments'
       ORDER BY ordinal_position`
    );
    const cols = Object.fromEntries(r.rows.map((x: any) => [x.column_name, x.data_type]));
    expect(cols).toMatchObject({
      id: "integer",
      claim_id: "integer",
      policy_id: "integer",
      score: "numeric",
      risk_band: "character varying",
      model_version: "character varying",
      features: "jsonb",
      created_at: "timestamp without time zone",
    });
  });

  it("leg 3: idempotent double apply", async () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
    await expect(client.query(sql)).resolves.toBeDefined();
  });

  it("leg 4: drizzle schema export matches the migrated table", async () => {
    const { fraudAssessments } = await import("../../drizzle/schema");
    expect(getTableName(fraudAssessments)).toBe("fraud_assessments");
    // Every writer/reader column name must agree with the migration.
    const colNames = Object.values(getTableColumns(fraudAssessments)).map(c => c.name);
    for (const expected of [
      "id", "claim_id", "policy_id", "score", "risk_band",
      "model_version", "features", "created_at",
    ]) {
      expect(colNames).toContain(expected);
    }
  });

  it("leg 5: scoreClaim-shaped row round-trips with values intact", async () => {
    // Exact shape of the mlScoringService.scoreClaim insert (2026-11-30).
    await client.query(
      `INSERT INTO fraud_assessments (claim_id, policy_id, score, risk_band, model_version, features)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        42,
        7,
        "0.61000",
        "medium",
        "heuristic-v1",
        JSON.stringify({ features: { amountToPremiumRatio: { raw: 8.8 } } }),
      ]
    );
    const r = await client.query(
      "SELECT * FROM fraud_assessments WHERE claim_id = 42"
    );
    expect(r.rows).toHaveLength(1);
    const row = r.rows[0];
    expect(Number(row.score)).toBeCloseTo(0.61, 5);
    expect(row.risk_band).toBe("medium");
    expect(row.model_version).toBe("heuristic-v1");
    expect(row.features.features.amountToPremiumRatio.raw).toBe(8.8);
    expect(row.created_at).toBeInstanceOf(Date); // real default timestamp
  });

  it("leg 6: documented rollback + clean re-apply", async () => {
    await client.query('DROP TABLE IF EXISTS "fraud_assessments"');
    expect(await tableExists("fraud_assessments")).toBe(false);
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
    await client.query(sql);
    expect(await tableExists("fraud_assessments")).toBe(true);
  });
});
