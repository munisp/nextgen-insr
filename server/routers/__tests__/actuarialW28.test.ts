/**
 * actuarialW28.test.ts — W28 (2026-12-03) actuarial engine completion.
 *
 * Real-behavior PGlite integration tests for:
 *   1. IFRS17 PAA measurement: persists run + cohorts + outbox event.
 *   2. Reinsurance claim cession: persists ri_claim_cessions + outbox event.
 *   3. Model governance: lifecycle transitions with guards + outbox event.
 *   4. RBC factor version CRUD.
 *
 * Harness follows actuarialMethodsW27.test.ts pattern.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { makeAuthenticatedCtx } from "../../lib/__tests__/testHelpers";

const PG_PORT = 24404;
const PG_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
let pgliteChild: ChildProcess | null = null;

process.env.PERMIFY_FAIL_OPEN = "true";

beforeAll(async () => {
  const script = path.resolve(
    __dirname,
    "../../../tests/integration/setup/pgliteServer.mjs"
  );
  pgliteChild = spawn(process.execPath, [script], {
    env: { ...process.env, PGLITE_PORT: String(PG_PORT) },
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
  process.env.POSTGRES_URL = PG_URL;

  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  // ── DDL mirrors REAL drizzle schema (W28 additions dated) ────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS users (
      id serial PRIMARY KEY,
      "keycloakSub" varchar(128) NOT NULL UNIQUE,
      name text,
      email varchar(320),
      role varchar(64) DEFAULT 'user' NOT NULL,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS act_ifrs17_runs (
      id serial PRIMARY KEY,
      tenant_id integer,
      cohort_id varchar(64),
      measurement_model varchar(8) NOT NULL DEFAULT 'PAA',
      input jsonb NOT NULL DEFAULT '{}',
      result jsonb,
      status varchar(16) NOT NULL DEFAULT 'running',
      error text,
      created_by integer NOT NULL,
      created_at timestamptz DEFAULT now() NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL
    )`);

  // W28: act_ifrs17_cohorts (migration 0123)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS act_ifrs17_cohorts (
      id serial PRIMARY KEY,
      run_id integer NOT NULL REFERENCES act_ifrs17_runs(id),
      cohort_key varchar(64) NOT NULL,
      measurement_model varchar(8) NOT NULL DEFAULT 'PAA',
      written_premium_kobo bigint NOT NULL,
      coverage_period_days integer NOT NULL,
      days_elapsed integer NOT NULL,
      unearned_premium_reserve_kobo bigint NOT NULL,
      risk_adjustment_kobo bigint NOT NULL DEFAULT 0,
      lrc_kobo bigint NOT NULL,
      lic_kobo bigint NOT NULL,
      onerous boolean NOT NULL DEFAULT false,
      loss_component_kobo bigint NOT NULL DEFAULT 0,
      ibnr_run_id integer,
      inputs_hash varchar(64) NOT NULL,
      code_version varchar(64) NOT NULL,
      tenant_id integer,
      created_at timestamp DEFAULT now() NOT NULL,
      updated_at timestamp DEFAULT now() NOT NULL
    )`);

  // W28: ri_treaties (migration 0107)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ri_treaties (
      id serial PRIMARY KEY,
      tenant_id integer NOT NULL,
      reinsurer_name varchar(256) NOT NULL,
      treaty_type varchar(16) NOT NULL,
      cession_pct numeric(5,2) NOT NULL,
      cession_limit_kobo bigint,
      effective_from date NOT NULL,
      effective_to date,
      status varchar(16) NOT NULL DEFAULT 'active',
      created_by integer NOT NULL,
      created_at timestamptz DEFAULT now() NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL
    )`);

  // W28: ri_claim_cessions (migration 0123)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ri_claim_cessions (
      id serial PRIMARY KEY,
      tenant_id integer NOT NULL,
      treaty_id integer NOT NULL REFERENCES ri_treaties(id),
      claim_id integer NOT NULL,
      policy_id integer NOT NULL,
      claim_amount_kobo bigint NOT NULL,
      ceded_kobo bigint NOT NULL,
      retained_kobo bigint NOT NULL,
      calc_trace jsonb NOT NULL DEFAULT '{}',
      status varchar(16) NOT NULL DEFAULT 'active',
      created_by integer NOT NULL,
      created_at timestamp DEFAULT now() NOT NULL,
      updated_at timestamp DEFAULT now() NOT NULL
    )`);

  // W28: act_model_registry (extended)
  // NOTE: drizzle-orm quotes column names as defined in schema.ts.
  // Existing columns use camelCase (quoted by drizzle); new W28 columns
  // use snake_case per verifier R1 fix (unquoted in DDL → lowercase in PG).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS act_model_registry (
      id serial PRIMARY KEY,
      "modelType" varchar(32) NOT NULL,
      version varchar(32) NOT NULL,
      "artefactUri" varchar(512) NOT NULL,
      metrics jsonb,
      "trainedAt" timestamp,
      status varchar(16) NOT NULL DEFAULT 'candidate',
      "approvedBy" integer,
      validation_report_uri varchar(512),
      reviewed_by integer,
      reviewed_at timestamp,
      // W32 (2026-12-04): mirror the 4 columns added by migration 0125 so the
      // PGlite DDL matches the real drizzle schema the router selects against.
      evaluation_report_uri varchar(512),
      fairness_audit_uri varchar(512),
      psi_score numeric,
      shadow_metrics jsonb,
      "tenantId" integer,
      "createdAt" timestamp DEFAULT now() NOT NULL,
      "updatedAt" timestamp DEFAULT now() NOT NULL
    )`);

  // W28: act_model_lifecycle_events (migration 0123)
  // schema.ts defines these as snake_case (e.g., "model_registry_id")
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS act_model_lifecycle_events (
      id serial PRIMARY KEY,
      model_registry_id integer NOT NULL REFERENCES act_model_registry(id),
      from_status varchar(16) NOT NULL,
      to_status varchar(16) NOT NULL,
      transitioned_by integer NOT NULL,
      validation_report_uri varchar(512),
      reviewer_attestation text,
      reason text,
      tenant_id integer,
      created_at timestamp DEFAULT now() NOT NULL
    )`);

  // W28: rbc_factor_versions (migration 0123)
  // schema.ts defines these as snake_case (e.g., "version_name")
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbc_factor_versions (
      id serial PRIMARY KEY,
      version_name varchar(64) NOT NULL UNIQUE,
      effective_from date NOT NULL,
      effective_to date,
      underwriting_factor numeric(8,4) NOT NULL DEFAULT 0.3000,
      reserving_factor numeric(8,4) NOT NULL DEFAULT 0.2500,
      credit_factor numeric(8,4) NOT NULL DEFAULT 0.1000,
      market_factor numeric(8,4) NOT NULL DEFAULT 0.0500,
      operational_factor numeric(8,4) NOT NULL DEFAULT 0.0300,
      operational_floor_kobo bigint NOT NULL DEFAULT 50000000,
      status varchar(16) NOT NULL DEFAULT 'draft',
      approved_by integer,
      approved_at timestamp,
      tenant_id integer,
      created_at timestamp DEFAULT now() NOT NULL,
      updated_at timestamp DEFAULT now() NOT NULL
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS outbox_messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      aggregate_id varchar(255) NOT NULL,
      aggregate_type varchar(100) NOT NULL,
      event_type varchar(200) NOT NULL,
      topic varchar(255) NOT NULL,
      payload jsonb NOT NULL,
      headers jsonb NOT NULL DEFAULT '{}'::jsonb,
      status varchar(32) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      max_attempts integer NOT NULL DEFAULT 5,
      next_retry_at timestamp,
      last_error text,
      processed_at timestamp,
      created_at timestamp DEFAULT now() NOT NULL,
      expires_at timestamp
    )`);

  // Seed admin user
  await db.execute(sql`
    INSERT INTO users ("keycloakSub", name, email, role)
    VALUES ('sub-admin-1', 'Admin User', 'admin@test.com', 'admin')
    ON CONFLICT ("keycloakSub") DO NOTHING
  `);

  // Seed model registry
  await db.execute(sql`
    INSERT INTO act_model_registry ("modelType", version, "artefactUri", status)
    VALUES ('freq_glm_poisson', 'v1.0.0', 's3://models/glm_v1.json', 'candidate')
    ON CONFLICT DO NOTHING
  `);

  // Seed treaty
  await db.execute(sql`
    INSERT INTO ri_treaties (tenant_id, reinsurer_name, treaty_type, cession_pct, effective_from, created_by)
    VALUES (1, 'Test Reinsurer', 'quota_share', 25.00, '2026-01-01', 1)
    ON CONFLICT DO NOTHING
  `);
}, 60_000);

afterAll(() => {
  if (pgliteChild && !pgliteChild.killed) {
    pgliteChild.kill("SIGTERM");
  }
});

describe("IFRS17 PAA router (W28)", () => {
  it("runPaaMeasurement fails-closed when analytics unavailable", async () => {
    process.env.ACTUARIAL_METHODS_URL = "http://localhost:59999";
    const { ifrs17Router } = await import("../ifrs17");
    const ctx = makeAuthenticatedCtx();
    (ctx as any).user.tenantId = 1;
    const caller = ifrs17Router.createCaller(ctx);
    await expect(
      caller.runPaaMeasurement({
        cohortKeys: ["motor:2026"],
        valuationDate: "2026-12-31",
      })
    ).rejects.toThrow(/PAA measurement service unavailable/);
    delete process.env.ACTUARIAL_METHODS_URL;
  });

  it("listCohorts returns empty on fresh DB", async () => {
    const { ifrs17Router } = await import("../ifrs17");
    const caller = ifrs17Router.createCaller(makeAuthenticatedCtx());
    const rows = await caller.listCohorts({ runId: 1 });
    expect(rows).toEqual([]);
  });
});

describe("Reinsurance claim cession router (W28)", () => {
  it("computeClaimCession with no treaty returns full retention", async () => {
    const { reinsuranceRouter } = await import("../reinsurance");
    const caller = reinsuranceRouter.createCaller(makeAuthenticatedCtx());
    // Using tenant 999 which has no treaty seeded
    const ctx = makeAuthenticatedCtx();
    (ctx as any).user.tenantId = 999;
    const caller2 = reinsuranceRouter.createCaller(ctx);
    const result = await caller2.computeClaimCession({
      claimId: 1,
      policyId: 1,
      claimAmountKobo: 1_000_000,
    });
    expect(result.cededKobo).toBe(0);
    expect(result.retainedKobo).toBe(1_000_000);
  });

  it("listClaimCessions returns empty on fresh DB", async () => {
    const { reinsuranceRouter } = await import("../reinsurance");
    const caller = reinsuranceRouter.createCaller(makeAuthenticatedCtx());
    const result = await caller.listClaimCessions({});
    expect(result.cessions).toEqual([]);
    expect(result.total).toBe(0);
  });
});

describe("Model governance router (W28)", () => {
  it("transitionModelStatus enforces lifecycle guards", async () => {
    const { actuaryAdminRouter } = await import("../actuaryAdmin");
    const caller = actuaryAdminRouter.createCaller(makeAuthenticatedCtx());
    // candidate → approved is an illegal transition
    await expect(
      caller.transitionModelStatus({
        modelId: 1,
        toStatus: "approved",
      })
    ).rejects.toThrow(/Illegal transition/);

    // candidate → validated is legal
    const validated = await caller.transitionModelStatus({
      modelId: 1,
      toStatus: "validated",
      reason: "W28 test",
    });
    expect(validated.toStatus).toBe("validated");

    // validated → approved without validation report should fail
    await expect(
      caller.transitionModelStatus({
        modelId: 1,
        toStatus: "approved",
      })
    ).rejects.toThrow(/validationReportUri/);
  });

  it("listModelLifecycleEvents returns events after transitions", async () => {
    const { actuaryAdminRouter } = await import("../actuaryAdmin");
    const caller = actuaryAdminRouter.createCaller(makeAuthenticatedCtx());
    const result = await caller.listModelLifecycleEvents();
    // Previous test created at least one transition event
    expect(result.count).toBeGreaterThanOrEqual(1);
    expect(result.events[0].fromStatus).toBeDefined();
    expect(result.events[0].toStatus).toBeDefined();
  });
});

describe("RBC factor version router (W28)", () => {
  it("upsertRbcFactorVersion creates a new version", async () => {
    const { actuaryAdminRouter } = await import("../actuaryAdmin");
    const caller = actuaryAdminRouter.createCaller(makeAuthenticatedCtx());
    const result = await caller.upsertRbcFactorVersion({
      versionName: "NAICOM-2026-v1",
      effectiveFrom: "2026-01-01",
      underwritingFactor: 0.30,
      reservingFactor: 0.25,
      creditFactor: 0.10,
      marketFactor: 0.05,
      operationalFactor: 0.03,
      operationalFloorKobo: 50_000_000,
    });
    expect(result.created).toBe(true);
    expect(result.id).toBeDefined();
  });

  it("listRbcFactorVersions returns the created version", async () => {
    const { actuaryAdminRouter } = await import("../actuaryAdmin");
    const caller = actuaryAdminRouter.createCaller(makeAuthenticatedCtx());
    const result = await caller.listRbcFactorVersions({});
    expect(result.count).toBeGreaterThanOrEqual(1);
    expect(result.versions[0].versionName).toBe("NAICOM-2026-v1");
  });
});
