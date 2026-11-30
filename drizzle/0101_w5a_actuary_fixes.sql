-- 0101_w5a_actuary_fixes.sql (W5-A, 2026-11-30) — actuary persistence contract
-- fixes (actuary-audit Q1/Q2 defect 3 + item 5 seed).
--
--   1. act_reserve_method enum extended with the 4 methods the Python engine
--      has always computed but could never persist (bootstrap_odp, cape_cod,
--      clark, pcdm) — all 7 reserving methods now persist as themselves.
--   2. act_triangles created — PgReserveRunStore.insert_triangle wrote it
--      since the engine shipped but 0096 never created it (every PG triangle
--      insert failed).
--   3. act_product_lines SEEDED with the real Nigerian line registry (the 22
--      act_product_line enum values) — previously empty, so nothing was an
--      actuary-managed line and the Go pricing service had no managed
--      registry to boot from.
--
-- Idempotent (IF NOT EXISTS / ON CONFLICT / DO blocks) — safe to re-apply,
-- matching the 0096 hand-written style.

-- ── 1. Reserve-method enum extension ─────────────────────────────────────────
DO $$ BEGIN ALTER TYPE "act_reserve_method" ADD VALUE 'bootstrap_odp'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "act_reserve_method" ADD VALUE 'cape_cod'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "act_reserve_method" ADD VALUE 'clark'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "act_reserve_method" ADD VALUE 'pcdm'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 2. Triangle snapshots (written by jobs/reserve_run.py:insert_triangle) ──
CREATE TABLE IF NOT EXISTS "act_triangles" (
  "id" serial PRIMARY KEY,
  "productLineId" integer NOT NULL REFERENCES "act_product_lines"("id"),
  "asOf" timestamp NOT NULL,
  "triangleType" varchar(32) NOT NULL,           -- paid | incurred
  "originPeriods" jsonb NOT NULL,                -- ordered origin labels
  "devPeriods" integer NOT NULL,                 -- development periods (count)
  "cells" jsonb NOT NULL,                        -- {origin: [dev0..devN]}
  "sourceRunId" integer REFERENCES "act_reserve_runs"("id"),
  "tenantId" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "acttri_line_asof_idx" ON "act_triangles" ("productLineId", "asOf");
CREATE INDEX IF NOT EXISTS "acttri_run_idx" ON "act_triangles" ("sourceRunId");

-- ── 3. Real Nigerian product-line registry seed ──────────────────────────────
-- ratingStyle per line follows the actuary-audit taxonomy (freq/sev GI lines,
-- mortality-based life lines, exposure-based specialty, parametric covers).
INSERT INTO "act_product_lines" ("code", "name", "ratingStyle") VALUES
  ('motor',            'Motor (private & commercial)',        'frequency_severity'),
  ('fire_property',    'Fire & Property',                     'frequency_severity'),
  ('health',           'Health (retail)',                     'frequency_severity'),
  ('hmo_health',       'HMO Health (group schemes)',          'frequency_severity'),
  ('liability',        'General Liability',                   'frequency_severity'),
  ('marine_hull',      'Marine Hull',                         'frequency_severity'),
  ('marine_cargo',     'Marine Cargo',                        'frequency_severity'),
  ('git',              'Goods In Transit',                    'frequency_severity'),
  ('oil_gas',          'Oil & Gas (energy risks)',            'exposure_based'),
  ('engineering_car',  'Engineering / Contractors All Risks', 'exposure_based'),
  ('bonds_surety',     'Bonds & Surety',                      'exposure_based'),
  ('agri_multi_peril', 'Agriculture Multi-Peril',             'frequency_severity'),
  ('livestock',        'Livestock',                           'frequency_severity'),
  ('parametric_crop',  'Parametric Crop (area-yield index)',  'parametric'),
  ('micro',            'Microinsurance (NAICOM micro)',       'burning_cost'),
  ('term_life',        'Term Life',                           'mortality_based'),
  ('whole_life',       'Whole Life',                          'mortality_based'),
  ('group_life',       'Group Life',                          'mortality_based'),
  ('credit_life',      'Credit Life',                         'mortality_based'),
  ('funeral',          'Funeral',                             'mortality_based'),
  ('annuity',          'Annuity (PenCom-regulated)',          'mortality_based'),
  ('takaful',          'Takaful (general & family)',          'frequency_severity')
ON CONFLICT ("code") DO NOTHING;
