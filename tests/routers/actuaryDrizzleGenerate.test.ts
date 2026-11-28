/**
 * actuaryDrizzleGenerate.test.ts — W34-D (2026-11-28) schema-generation
 * acceptance test for the actuary drizzle/schema.ts additions.
 *
 * Design acceptance (Appendix H, Leg D): "schema additions pass drizzle-kit
 * generate idempotency (re-generation = empty diff)".
 *
 * 2026-11-29 (C6 port, closes T-C5-1): ported from the deleted
 * insureportal/tests/routers/actuaryDrizzleGenerate.test.ts (commit
 * f959477b), adapted to root. Root's drizzle.config.ts correctly points at
 * ./drizzle/schema.ts (the ip-side stale-config discrepancy does not exist
 * here), but the test still invokes drizzle-kit with explicit CLI flags into
 * a SCRATCH output dir so the canonical drizzle/ chain (hand-written
 * 0043–0096, no meta journal) is never polluted by a test run.
 *
 * Asserts:
 *   1. A first `drizzle-kit generate` against drizzle/schema.ts into a
 *      scratch output dir emits SQL containing all 12 actuary tables
 *      (proves the ported definitions are generate-consistent — types,
 *      enums, FK references, index objects all parse).
 *   2. A SECOND generate against the same output dir is an EMPTY diff
 *      ("No schema changes, nothing to migrate") — re-generation is
 *      idempotent.
 *
 * The scratch dir lives under tests/ (drizzle-kit 0.31.x mishandles
 * absolute --out paths; verified 2026-11-28) and is removed after the run.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 2026-11-29 (C6): two-levels-up repo-root convention (root tree is one
// directory shallower than the deleted ip tree).
const REPO_ROOT = path.resolve(__dirname, "../..");
const OUT_DIR = path.join(REPO_ROOT, "tests", ".tmp-actuary-dk");
const DRIZZLE_KIT = path.join(REPO_ROOT, "node_modules", "drizzle-kit", "bin.cjs");
// 2026-11-29 (C6 root adaptation): ip ran `node node_modules/.bin/drizzle-kit`
// — that works only when .bin holds a JS shim. Root installs via pnpm, whose
// .bin entry is a POSIX shell script, so the test resolves the real JS entry
// (drizzle-kit/bin.cjs) directly. Same CLI, same flags — no behavior change.

const ACTUARY_TABLES = [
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

function generate(): string {
  return execFileSync(
    process.execPath,
    [
      DRIZZLE_KIT,
      "generate",
      "--schema=./drizzle/schema.ts",
      `--out=${path.relative(REPO_ROOT, OUT_DIR)}`,
      "--dialect=postgresql",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 300_000 }
  );
}

function sqlFiles(): string[] {
  return fs
    .readdirSync(OUT_DIR)
    .filter(f => f.endsWith(".sql"))
    .sort();
}

beforeAll(() => {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
});

afterAll(() => {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
});

describe("W34-D: drizzle-kit generate over the actuary schema additions", () => {
  it("first generate emits SQL containing all 12 actuary tables", () => {
    const out = generate();
    const files = sqlFiles();
    expect(files.length).toBe(1);
    const sql = fs.readFileSync(path.join(OUT_DIR, files[0]), "utf8");
    for (const t of ACTUARY_TABLES) {
      expect(sql, `generated SQL missing CREATE TABLE "${t}"`).toContain(
        `CREATE TABLE "${t}"`
      );
    }
    expect(out).toContain("Your SQL migration file");
  });

  it("second generate is an EMPTY diff (re-generation idempotency)", () => {
    const out = generate();
    expect(out).toContain("No schema changes, nothing to migrate");
    // Still exactly one migration file — no new SQL was emitted.
    expect(sqlFiles().length).toBe(1);
  });
});
