#!/usr/bin/env node
/**
 * Root-tree esbuild parse/bundle gate (HARD fail, no ratchet).
 *
 * 2026-11-28 (C4b, merge-plan §4 decision 1): RETARGETED from
 * scripts/check-insureportal-parse.mjs. The insureportal tree is fully
 * ported (C1–C3) and scheduled for deletion in C5; the parse sweep that
 * caught the W22-B production SyntaxError class now guards the UNIFIED
 * root tree instead. Root previously had no equivalent sweep (root tsc
 * covers client/src+server+shared but NOT drizzle/ or tests/, and tsc is
 * a ratchet, not a hard parse gate).
 *
 * What it does:
 *   1. Parse sweep: runs esbuild on every .ts/.tsx under
 *      {server,client/src,shared,drizzle,tests} (repo root).
 *      ANY parse error fails the gate (exit 1). No baseline, no ratchet.
 *   2. Bundle gate: bundles server/_core/index.ts exactly like the server
 *      half of `pnpm build` (see package.json: `esbuild server/_core/index.ts
 *      --platform=node --packages=external --bundle --format=esm`). ANY
 *      error fails.
 *
 * Sole exclusion — drizzle/relations.ts:
 *   Carries the same real measured defect as the insureportal copy:
 *   duplicate `export const usersRelations` (2 occurrences, esbuild:
 *   "Multiple exports with the same name"). It is drizzle-kit generated
 *   dead code: nothing imports it (verified by grep 2026-11-28 — the only
 *   references are path joins in server/sprint85-phase2.test.ts fixtures,
 *   not imports), and the root tsconfig include (client/src, server,
 *   shared) never covered it. Sweeping it would hard-fail CI on a file
 *   the project itself does not build or typecheck. The exclusion is
 *   documented here rather than silently widening the hole.
 *
 * Exit 2 = infrastructure failure (esbuild missing/crashed). Exit 2 is a
 * CI failure too: a missing esbuild must NEVER masquerade as "0 errors".
 *
 * Usage:
 *   node scripts/check-parse.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// 2026-11-28 (C4b): sole exclusion, documented in the header comment.
const EXCLUDED = new Set(["drizzle/relations.ts"]);

const SWEEP_DIRS = ["server", join("client", "src"), "shared", "drizzle", "tests"];

// Resolve the ROOT lockfile-pinned esbuild (devDependency, so the gate is
// faithful to pnpm-lock.yaml), not whatever happens to be on PATH.
const require = createRequire(join(root, "package.json"));
let esbuildBin;
try {
  const pkgJson = require.resolve("esbuild/package.json");
  esbuildBin = join(dirname(pkgJson), "bin", "esbuild");
  // Optional dependency hoisting can place the binary package differently;
  // the bin/esbuild JS shim always exists in the esbuild package itself.
} catch (err) {
  console.error(`check-parse: cannot resolve esbuild from repo root: ${err.message}`);
  console.error("Run `pnpm install --frozen-lockfile` first (CI does this).");
  process.exit(2);
}
if (!existsSync(esbuildBin)) {
  console.error(`check-parse: esbuild binary missing at ${esbuildBin}`);
  process.exit(2);
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "build") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if ([".ts", ".tsx"].includes(extname(entry))) yield full;
  }
}

// ── Phase 1: per-file parse sweep ──────────────────────────────────────
const failures = [];
let swept = 0;
for (const dir of SWEEP_DIRS) {
  const abs = join(root, dir);
  if (!existsSync(abs)) continue;
  for (const file of walk(abs)) {
    const rel = relative(root, file).split("\\").join("/");
    if (EXCLUDED.has(rel)) continue;
    swept++;
    const run = spawnSync(esbuildBin, [file, "--outfile=/dev/null", "--log-level=error"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error || run.signal) {
      console.error(`check-parse: esbuild crashed on ${rel} (signal=${run.signal})`);
      process.exit(2);
    }
    if (run.status !== 0) {
      failures.push(rel);
      console.error(`PARSE FAIL: ${rel}`);
      if (run.stderr) console.error(run.stderr.slice(0, 2000));
    }
  }
}
console.log(`check-parse: swept ${swept} file(s), ${failures.length} parse failure(s)`);
if (swept === 0) {
  console.error("check-parse: 0 files swept — repo tree missing? Failing closed.");
  process.exit(2);
}
if (failures.length > 0) {
  console.error(
    `FAIL: ${failures.length} file(s) have hard parse errors. ` +
      `This is the W22-B defect class (SyntaxError on main) — there is no ratchet; fix the syntax.`
  );
  process.exit(1);
}

// ── Phase 2: server bundle gate (mirrors `pnpm build` server half) ─────
const outdir = mkdtempSync(join(tmpdir(), "root-esbuild-"));
const bundle = spawnSync(
  esbuildBin,
  [
    join("server", "_core", "index.ts"),
    "--platform=node",
    "--packages=external",
    "--bundle",
    "--format=esm",
    `--outdir=${outdir}`,
  ],
  { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
);
if (bundle.error || bundle.signal) {
  console.error(`check-parse: bundle esbuild crashed (signal=${bundle.signal})`);
  process.exit(2);
}
const errors = ((bundle.stderr || "").match(/\[ERROR\]/g) || []).length;
if (bundle.status !== 0 || errors > 0) {
  console.error(`check-parse: server bundle gate FAILED (${errors} error(s))`);
  if (bundle.stderr) console.error(bundle.stderr.slice(0, 4000));
  process.exit(1);
}
console.log("check-parse: server bundle gate OK");
