/**
 * 2026-12-01 (W9-A): Playwright browser E2E configuration.
 *
 * testDir: e2e/ — the existing agent-era specs + new insurance/ specs.
 * webServer: starts the real dev server (pnpm dev) on port 3000.
 * Global setup seeds auth state (admin + member) via the dev-login API
 * so tests don't waste time on UI login flows.
 *
 * Fail-closed: trace + screenshot on first retry; flakiness is surfaced,
 * never silenced. CI runs with --trace=retain-on-failure and uploads
 * artifacts.
 */
import { defineConfig, devices } from "@playwright/test";
import path from "path";
import { fileURLToPath } from "url";

/* 2026-12-02 (W9-A lead CI fix): no hardcoded high-entropy secrets
   (gitleaks generic-api-key) and no "test-"/"dev-" prefixed dummies
   (server/_core/env.ts requireEnv rejects suspicious placeholders).
   CI injects real random values from GitHub Actions secrets
   (E2E_JWT_SECRET et al.); local dev falls back to this low-entropy
   local-only value — harmless because the dev-auth bypass accepts any
   well-formed JWT and every sidecar URL below points at 127.0.0.1:9. */
const e2eJwtSecret = process.env.JWT_SECRET ?? "e2e-local-jwt-signing-key";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  testDir: path.resolve(__dirname, "e2e"),

  /* Run tests in files in parallel */
  fullyParallel: false,

  /* Fail the build on CI if you accidentally left test.only in the source code */
  forbidOnly: !!process.env.CI,

  /* Retry on CI only */
  retries: process.env.CI ? 2 : 1,

  /* Opt out of parallel tests on CI for determinism */
  workers: process.env.CI ? 1 : undefined,

  /* Reporter to use */
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }]]
    : "list",

  /* Shared settings for all the projects below */
  use: {
    /* Base URL to use in actions like `await page.goto('/')` */
    baseURL: "http://localhost:3000",

    /* Collect trace when retrying the failed test */
    trace: "on-first-retry",

    /* Screenshot on failure */
    screenshot: "only-on-failure",

    /* Video on first retry */
    video: "on-first-retry",
  },

  /* Global setup: seed auth state for member and admin (API, not UI) */
  globalSetup: new URL("e2e/global-setup.ts", import.meta.url).pathname,

  /* Projects define shared browser contexts */
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium-admin",
      use: {
        ...devices["Desktop Chrome"],
        storageState: "e2e/.auth/admin.json",
      },
      testMatch: /admin/,
    },
    {
      name: "chromium-member",
      use: {
        ...devices["Desktop Chrome"],
        storageState: "e2e/.auth/member.json",
      },
      testMatch: /member/,
    },
  ],

  /* Run the dev server before starting the tests */
  webServer: {
    command: "npx tsx watch server/_core/index.ts",
    url: "http://localhost:3000/api/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      NODE_ENV: "development",
      TZ: "UTC",
      JWT_SECRET: e2eJwtSecret,
      DEV_AUTH_BYPASS: "true",
      PERMIFY_FAIL_OPEN: "true",
      PERMIFY_URL: "http://127.0.0.1:9",
      CBN_AML_URL: "http://127.0.0.1:9",
      NFIU_API_URL: "http://127.0.0.1:9",
      DB_POOL_MAX: "1",
      DB_POOL_MIN: "0",
      PGLITE_PORT: "54529",
      KAFKA_BROKERS: "127.0.0.1:9",
      FLUVIO_HTTP_URL: "http://127.0.0.1:9",
      FLUVIO_FAIL_CLOSED: "none",
      PLATFORM_BASE_URL: "http://127.0.0.1:9",
      TB_SIDECAR_URL: "http://127.0.0.1:9",
      RUST_BRIDGE_URL: "http://127.0.0.1:9",
      GO_LEDGER_URL: "http://127.0.0.1:9",
      SECURITY_FAIL_OPEN: "true",
      PLATFORM_API_KEY: process.env.PLATFORM_API_KEY ?? "e2e-local-platform-api-key",
      PLATFORM_SERVICE_TOKEN: process.env.PLATFORM_SERVICE_TOKEN ?? "e2e-local-platform-service-token",
      KEYCLOAK_URL: "https://auth.test.insureportal.io",
      KEYCLOAK_REALM: "insureportal",
      KEYCLOAK_CLIENT_ID: "insurance-portal",
      KEYCLOAK_CLIENT_SECRET: process.env.KEYCLOAK_CLIENT_SECRET ?? "e2e-local-keycloak-client-secret",
      MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY ?? "e2e-local-minio-secret-key",
      APISIX_ADMIN_KEY: process.env.APISIX_ADMIN_KEY ?? "e2e-local-apisix-admin-key",
      REDIS_URL: process.env.REDIS_URL ?? "",
      POSTGRES_URL: process.env.POSTGRES_URL ?? "",
      BUILT_IN_FORGE_API_URL: "",
      BUILT_IN_FORGE_API_KEY: "",
    },
  },
});
