import { defineConfig } from "vitest/config";
import path from "path";

const templateRoot = path.resolve(import.meta.dirname);

/**
 * Integration test configuration.
 *
 * Runs the tests in tests/integration against a REAL PostgreSQL database:
 *   - POSTGRES_URL set in the environment  -> used as-is (CI postgres service)
 *   - otherwise                            -> globalSetup spawns a PGlite
 *     wire-protocol server (see tests/integration/setup/globalSetup.ts)
 *
 * PGlite serves a single client and the whole suite shares one database,
 * so files run sequentially in a single fork without module isolation.
 */
export default defineConfig({
  root: templateRoot,
  resolve: {
    alias: {
      "@": path.resolve(templateRoot, "client", "src"),
      "@shared": path.resolve(templateRoot, "shared"),
      // 2026-11-28 (C3): @schema alias (C0) extended to this config — ported
      // routers import schema via @schema.
      "@schema": path.resolve(templateRoot, "drizzle", "schema.ts"),
      "@assets": path.resolve(templateRoot, "attached_assets"),
    },
  },
  test: {
    name: "integration",
    include: ["tests/integration/**/*.integration.test.ts"],
    // 2026-11-28 (C3): the 10 insureportal-ported suites are excluded here and
    // run via vitest.integration.isolated.config.ts. They follow ip's
    // per-suite PGlite respawn harness (own spawned instance + DDL + pool
    // end), which is incompatible with this config's shared single-fork module
    // state (a pool error poisons server/db's cached error for every later
    // file). The isolated config gives each ported file a fresh fork.
    // 2026-11-28 (T-C3-4): tc34LoyaltyTransactions follows the same per-suite
    // PGlite respawn harness and is excluded here for the same reason.
    // 2026-11-29 (T-C5-1/C6): actuaryMigration follows the same per-suite
    // PGlite respawn harness (own spawned instance + real migration apply +
    // pool end in afterAll) and is excluded here for the same reason; the
    // shared-exclude ≡ isolated-include invariant is maintained 12↔12
    // (measured by diffing the two lists — identical sets).
    exclude: [
      "tests/integration/actuaryMigration.integration.test.ts",
      "tests/integration/commissionApproveK.integration.test.ts",
      "tests/integration/disputeResolutionW31.integration.test.ts",
      "tests/integration/merchantPayoutH2.integration.test.ts",
      "tests/integration/tc34LoyaltyTransactions.integration.test.ts",
      "tests/integration/w29Analytics.integration.test.ts",
      "tests/integration/w30SavingsPension.integration.test.ts",
      "tests/integration/w31FloatStatsReplenishment.integration.test.ts",
      "tests/integration/w31SavingsPensionTax.integration.test.ts",
      "tests/integration/w31dLoyaltyReferral.integration.test.ts",
      "tests/integration/w32FloatReplenishmentHardening.integration.test.ts",
      "tests/integration/w32cContractDrift.integration.test.ts",
    ],
    environment: "node",
    fileParallelism: false,
    pool: "forks",
    poolOptions: {
      forks: {
        singleFork: true,
        isolate: false,
      },
    },
    globalSetup: ["./tests/integration/setup/globalSetup.ts"],
    setupFiles: ["./vitest.setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    env: {
      NODE_ENV: "test",
      TZ: "UTC",
      // JWT secret for the test context (context.ts requires one outside
      // dev/test; NODE_ENV=test also bypasses the production guard).
      JWT_SECRET: "integration-jwt-secret-9f27c1e4b8d34a06",
      // Authorization fail-open: no Permify sidecar in integration tests.
      PERMIFY_FAIL_OPEN: "true",
      PERMIFY_URL: "http://127.0.0.1:9",
      // External compliance endpoints pointed at a dead local port so network
      // calls fail fast and routers must persist honest "pending" records.
      CBN_AML_URL: "http://127.0.0.1:9",
      NFIU_API_URL: "http://127.0.0.1:9",
      // Single-connection pool for PGlite (defaults unchanged in prod code).
      DB_POOL_MAX: "1",
      DB_POOL_MIN: "0",
      // Fire-and-forget middleware/sidecar clients: fail fast instead of
      // waiting on DNS/timeouts for nonexistent infra.
      // NOTE: REDIS_URL is deliberately NOT set here. Distributed locks and
      // token blacklists are FAIL-CLOSED, so the suite needs a REAL Redis:
      // CI provides the redis:7 service via REDIS_URL in the workflow env;
      // locally globalSetup spawns an in-process mini-Redis fallback.
      // NOTE: TB_SIDECAR_URL is deliberately NOT set here either. Ledger
      // writes (tbCreateTransfer / tbEnsureAgentAccount) are FAIL-CLOSED
      // since dd-tb, so the suite needs a REAL ledger endpoint: pointing at
      // a dead port made 27 money-path tests throw during seeding. Unless
      // TB_SIDECAR_URL is provided (a real tb-sidecar + TigerBeetle stack),
      // globalSetup spawns the protocol-faithful in-process mini ledger
      // (tests/integration/setup/miniTigerBeetle.ts) and exports its URL
      // before workers fork — an env entry here would OVERRIDE that.
      KAFKA_BROKERS: "127.0.0.1:9",
      FLUVIO_HTTP_URL: "http://127.0.0.1:9",
      // 2026-11-29 (W1-S): fluvio publishes are fail-closed in prod; tests
      // pin a dead port, so the legacy warn-only mode is pinned here
      // explicitly (TESTS ONLY — never set in production).
      FLUVIO_FAIL_CLOSED: "none",
      PLATFORM_BASE_URL: "http://127.0.0.1:9",
      RUST_BRIDGE_URL: "http://127.0.0.1:9",
      GO_LEDGER_URL: "http://127.0.0.1:9",
      PYTHON_ML_URL: "http://127.0.0.1:9",
      // Required at import time by server/_core/env.ts (throws when missing).
      PLATFORM_API_KEY: "integration-platform-key-c41f9e2a",
      PLATFORM_SERVICE_TOKEN: "integration-service-token-b87d30f1",
      KEYCLOAK_URL: "https://auth.test.insureportal.io",
      KEYCLOAK_REALM: "insureportal",
      KEYCLOAK_CLIENT_ID: "insurance-portal",
      KEYCLOAK_CLIENT_SECRET: "integration-keycloak-secret-55aa02d9",
      MINIO_SECRET_KEY: "integration-minio-secret-6c2b91e0",
      APISIX_ADMIN_KEY: "integration-apisix-key-a04d77c3",
      // POSTGRES_URL is intentionally NOT set here: it is passed through from
      // the environment when provided (CI), otherwise globalSetup spawns
      // PGlite and exports the connection string before workers start.
    },
  },
});
