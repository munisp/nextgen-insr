/**
 * 2026-12-01 (W9-A fix2): Insurance golden path — underwriting queue → risk
 * assessment → decision.
 *
 * JOURNEY ASSERTION: with the W9-A prefix patch applied
 * (ADMIN_DASHBOARD_PREFIXES includes /underwriting-queue and
 * /risk-assessment), the dev-auth bypass lets the Playwright browser reach
 * these pages through DashboardLayout's Keycloak auth.
 *
 * /underwriting-queue assertions (exact copy):
 *   - Heading "Underwriting Queue"
 *   - Subtitle "Referrals awaiting an underwriting decision (SLA-tracked)"
 *   - Status filter trigger exists
 *   - Coverage type filter exists
 *   - Refresh button exists
 *   - Card title "Open referrals (0)" (honest empty state — no DB seed)
 *
 * /risk-assessment assertions (no applicationId):
 *   - Renders guidance "No referral selected — pick one from the
 *     underwriting queue."
 *
 * HONEST BLOCKER (2026-12-01): POSTGRES_URL is unset in this sandbox, so the
 * server returns DB-unavailable errors. The heading, filters, and card title
 * are still visible because they are static render path. In CI (with postgres
 * service) the query would complete and show either real rows or the exact
 * empty-state copy "No referrals match these filters — the queue is clear."
 *
 * Ticket: W9-A-BLOCKER-002 — seed at least one underwriting referral
 * (status="referred") in the Playwright global setup so the queue shows a
 * real row and the risk-assessment journey can assert a decision flip.
 */
import { test, expect } from "@playwright/test";

test.describe("Underwriting queue → risk assessment — journey", () => {
  test("queue renders exact heading, filters, and honest empty count", async ({
    page,
  }) => {
    await page.goto("/underwriting-queue");

    // Heading is exact
    await expect(page.locator("h1").first()).toContainText(
      "Underwriting Queue",
      { timeout: 5_000 }
    );

    // Subtitle is exact
    await expect(page.locator("body")).toContainText(
      "Referrals awaiting an underwriting decision (SLA-tracked)"
    );

    // Status filter exists
    const statusTrigger = page.locator('[id="uw-status-filter"]').first();
    await expect(statusTrigger).toBeVisible();

    // Coverage type filter exists
    const coverageInput = page.locator('[id="uw-coverage-filter"]').first();
    await expect(coverageInput).toBeVisible();

    // Refresh button exists
    const refreshBtn = page.locator('button:has-text("Refresh")').first();
    await expect(refreshBtn).toBeVisible();

    // Card title shows honest empty count
    await expect(page.locator("body")).toContainText("Open referrals (0)", {
      timeout: 5_000,
    });
  });

  test("risk assessment renders no-id guidance", async ({ page }) => {
    await page.goto("/risk-assessment");

    // Guidance text for missing applicationId
    await expect(page.locator("body")).toContainText(
      "No referral selected — pick one from the",
      { timeout: 5_000 }
    );
    await expect(page.locator("body")).toContainText("underwriting queue");
  });
});
