/**
 * 2026-12-02 (W9-A e2e reconciliation): Insurance golden path —
 * underwriting queue → risk assessment → decision.
 *
 * Rewritten against the SEEDED healthy-DB environment. Seed.mjs creates
 * underwriting application UWA-2026-0003 with status="referred"
 * (customerId=3, agentId=9, productId=3, riskCategory=high). The queue
 * therefore shows 1 referred item, not 0.
 *
 * The heading, filters, and card title are static render path and survive
 * regardless of DB state.
 */
import { test, expect } from "@playwright/test";

test.describe("Underwriting queue → risk assessment — journey", () => {
  // 2026-12-02 (W9-A e2e reconciliation): rewritten from "honest empty
  // count (0)" to REAL seeded-data assertion. Seed.mjs inserts:
  //   UWA-2026-0003 status=referred riskCategory=high sumInsured=40000000.00
  test("queue renders exact heading, filters, and real seeded count", async ({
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

    // Card title shows the REAL seeded count (1 referred application)
    await expect(page.locator("body")).toContainText("Open referrals (1)", {
      timeout: 5_000,
    });

    // The seeded referral reference is visible in the table
    await expect(page.locator("body")).toContainText("UWA-2026-0003");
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
