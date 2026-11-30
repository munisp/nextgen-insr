-- 0104_w5d_actuary_depth.sql (W5-D, 2026-11-30) — actuary depth wave
-- persistence for the NEW analytics modules shipped in this wave
-- (actuary-engine/analytics/actuary_analytics/{simulator,ifrs17,curves}):
--
--   1. act_sim_runs — product-simulator what-if runs. Every row carries a
--      `labels` jsonb with simulation=true / filedRates=false /
--      notForFiling=true enforced by the writer (simulator/persistence.py
--      rejects unlabelled results). There is deliberately NO approval
--      lifecycle here: simulations are analyses, not filings — nothing to
--      approve. `status` is informational only ('completed' at insert).
--   2. act_ifrs17_measurements — GMM BEL/RA/CSM scaffolding outputs
--      (ifrs17/measurement.py). Status 'draft' at insert; finance
--      sign-off happens outside the module (nothing self-approves).
--   3. act_discount_curves — audit-trail snapshots of validated NGN curve
--      configs (curves/persistence.py). The config file remains the
--      source of truth (staleness gate lives in curves/ngn.py); this
--      table makes every reserving/IFRS17 run traceable to the exact
--      curve version used.
--
-- Hand-written, idempotent (IF NOT EXISTS) — matches the 0096/0101 style;
-- applied exactly-once by the step-4b ledger.

-- ── 1. Simulation runs ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "act_sim_runs" (
  "id" serial PRIMARY KEY,
  "simType" varchar(48) NOT NULL,                -- gi_freqsev_what_if | term_life_profit_test_what_if
  "productLine" varchar(64) NOT NULL,            -- free text: hypothetical products need no registry row
  "asOf" timestamp NOT NULL,
  "spec" jsonb NOT NULL,                         -- full simulation specification (assumptions)
  "results" jsonb NOT NULL,                      -- full simulator output incl. labels + disclaimer
  "nPaths" integer,                              -- MC paths (NULL for the deterministic life archetype)
  "seed" bigint,                                 -- pinned seed (reproducibility)
  "labels" jsonb NOT NULL,                       -- {simulation:true, filedRates:false, notForFiling:true, ...}
  "status" varchar(16) DEFAULT 'completed' NOT NULL,
  "createdBy" varchar(128),
  "tenantId" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "actsim_line_asof_idx" ON "act_sim_runs" ("productLine", "asOf");
CREATE INDEX IF NOT EXISTS "actsim_type_idx" ON "act_sim_runs" ("simType");
CREATE INDEX IF NOT EXISTS "actsim_tenantId_idx" ON "act_sim_runs" ("tenantId");

-- ── 2. IFRS 17 GMM measurements ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "act_ifrs17_measurements" (
  "id" serial PRIMARY KEY,
  "groupCode" varchar(128) NOT NULL,             -- IFRS 17 group of contracts identifier
  "asOf" timestamp NOT NULL,
  "bel" double precision NOT NULL,               -- PV(outflows) - PV(inflows)
  "ra" double precision NOT NULL,                -- risk adjustment (technique recorded)
  "csm" double precision NOT NULL,               -- contractual service margin at initial recognition
  "lossComponent" double precision NOT NULL,     -- > 0 iff onerous
  "onerous" boolean NOT NULL,
  "raTechnique" varchar(512) NOT NULL,           -- declared RA technique string (no hidden heuristics)
  "raConfidence" double precision,               -- disclosed confidence level when kernel-derived
  "csmSchedule" jsonb NOT NULL,                  -- coverage-unit release schedule
  "curveCode" varchar(64),                       -- e.g. FGN-NGN-BENCHMARK (traceability)
  "curveVersion" varchar(64),                    -- curve config version used for discounting
  "assumptionSetId" integer,
  "status" varchar(16) DEFAULT 'draft' NOT NULL, -- draft; finance sign-off is external
  "tenantId" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "actifrs_group_asof_idx" ON "act_ifrs17_measurements" ("groupCode", "asOf");
CREATE INDEX IF NOT EXISTS "actifrs_tenantId_idx" ON "act_ifrs17_measurements" ("tenantId");

-- ── 3. Discount-curve snapshots (audit trail) ────────────────────────────────
CREATE TABLE IF NOT EXISTS "act_discount_curves" (
  "id" serial PRIMARY KEY,
  "curveCode" varchar(64) NOT NULL,              -- e.g. FGN-NGN-BENCHMARK
  "currency" varchar(8) NOT NULL,                -- loader enforces NGN for the FGN curve
  "version" varchar(64) NOT NULL,
  "asOf" timestamp NOT NULL,
  "method" varchar(16) NOT NULL,                 -- loglinear | nss
  "points" jsonb NOT NULL,                       -- [{tenorYears, yieldPct, observedAt, source, derived}]
  "provenance" jsonb NOT NULL,                   -- compiler, retrieval notes, coverage gaps
  "tenantId" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "actcurves_code_version_idx" ON "act_discount_curves" ("curveCode", "version");
CREATE INDEX IF NOT EXISTS "actcurves_tenantId_idx" ON "act_discount_curves" ("tenantId");
