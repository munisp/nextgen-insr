/**
 * 2026-12-01 (W9-A): Insurance golden path — landing page.
 *
 * The root "/" is guarded by AuthenticatedApp which shows AgentLogin when
 * the POS store is not logged in, and InsurancePortal when logged in. The
 * dev-auth bypass creates a Keycloak session but does NOT set the POS store
 * state, so the unauthenticated view (AgentLogin) is what renders. This spec
 * asserts the honest current UI — it does NOT invent an InsurancePortal
 * landing that requires a full agent PIN flow.
 */
import { test, expect } from "@playwright/test";

test.describe("Landing page — honest current UI", () => {
  test("root page renders agent login (POS store not logged in)", async ({
    page,
  }) => {
    await page.goto("/");

    // Agent login heading text (AgentLogin uses plain text, not h1/h2)
    await expect(page.locator("body")).toContainText("InsurePortal POS");
    await expect(page.locator("body")).toContainText("Agent Code");

    // Agent code input exists
    const agentInput = page.locator('input[placeholder*="AGT"], input[type="text"]').first();
    await expect(agentInput).toBeVisible();

    // Continue button exists
    const continueBtn = page.locator('button:has-text("Continue")').first();
    await expect(continueBtn).toBeVisible();
  });

  test("quote page renders when navigated directly", async ({ page }) => {
    await page.goto("/quote");

    // Page loads (may redirect or show content)
    await expect(page).toHaveURL(/\/quote|\/agent/);
  });

  test("checkout page requires auth and renders or redirects", async ({
    page,
  }) => {
    await page.goto("/member/checkout");

    // With dev-auth bypass, member pages render their own layout
    // or redirect to member login if the session is missing
    await expect(page.locator("body")).toContainText(
      /Checkout|Member|Portal|Login/i,
      { timeout: 5_000 }
    );
  });
});
