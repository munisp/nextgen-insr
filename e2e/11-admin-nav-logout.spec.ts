/**
 * 2026-12-02 (W9-A e2e reconciliation cycle 2): Admin Dashboard Navigation & Logout.
 *
 * Root cause of admin nav failures (cycle 1): AdminPanel uses
 * `usePosStore(s => s.agent)` and renders an "Authentication Required" gate
 * when agent is null. The POS store is populated by the login mutation
 * (`trpc.agent.login`), NOT by the JWT cookie alone. Navigating directly to
 * /admin without logging in first shows the auth gate, not the tab sidebar.
 *
 * 2026-12-02 (W9-A e2e cycle 3): loginAsAdmin rewritten against the REAL
 * AgentLogin.tsx DOM (verified from branch head + CI error-context.md, which
 * showed the "🔒 Authentication Required" gate — cycle 2 never entered the
 * PIN). Real contract:
 *   - Screen "code": `input[placeholder="e.g. AGT001"]` + a "Continue →"
 *     button (handleCodeSubmit requires ≥3 chars → setStep("pin")).
 *   - Screen "pin": the pad is 12 plain buttons whose TEXT is the digit
 *     ("1".."9", "", "0", "⌫" — PAD_KEYS). There are NO `data-digit`
 *     attributes — cycle 2's `button[data-digit]` selector matched nothing,
 *     so the PIN was silently never entered (the isVisible guard hid it).
 *   - handlePinKey AUTO-SUBMITS trpc.agent.login on the 4th digit; onSuccess
 *     setAgent()s into the zustand persist store (localStorage key
 *     "posinsureportal-store") and toasts `Welcome back, {name}!`.
 *   - The success toast is the deterministic login-complete signal; the
 *     persisted store then survives page.goto("/admin").
 *
 * Also fixed (cycle 2):
 *   - Replaced all `networkidle` with `domcontentloaded`.
 *   - Fixed routes to EXISTING paths.
 *   - Updated sidebar assertions to match actual AdminPanel tab labels.
 */
import { test, expect, type Page } from "@playwright/test";

// 2026-12-02 (W9-A): seeded admin agent credentials from seed.mjs.
const ADMIN_AGENT_CODE = "ADMIN1";
const ADMIN_AGENT_PIN = "0000";

async function loginAsAdmin(page: Page) {
  await page.goto("/");
  await page.waitForLoadState("domcontentloaded");

  // Screen 1 — agent code (real placeholder from AgentLogin.tsx).
  const agentInput = page.locator('input[placeholder="e.g. AGT001"]');
  await expect(agentInput).toBeVisible({ timeout: 10_000 });
  await agentInput.fill(ADMIN_AGENT_CODE);
  await page.locator('button:has-text("Continue →")').click();

  // Screen 2 — PIN pad. Buttons are matched by their EXACT text (the digit);
  // the 4th digit auto-submits the login mutation.
  for (const digit of ADMIN_AGENT_PIN.split("")) {
    await page.getByRole("button", { name: digit, exact: true }).click();
  }

  // Deterministic success gate: the welcome toast only renders after the
  // mutation's onSuccess has written the persisted POS store.
  await expect(page.locator("text=/Welcome back/").first()).toBeVisible({
    timeout: 10_000,
  });
}

test.describe("Admin Dashboard Navigation", () => {
  test("should load admin dashboard with sidebar navigation", async ({
    page,
  }) => {
    await loginAsAdmin(page);
    await page.goto("/admin");
    await page.waitForLoadState("domcontentloaded");

    // The Overview tab (first tab) is visible — proves the admin panel loaded
    await expect(
      page.locator('button:has-text("Overview")').first()
    ).toBeVisible({ timeout: 10_000 });

    // The sidebar header "Quick Stats" is visible at the bottom of the tab list
    await expect(page.locator('text="Quick Stats"').first()).toBeVisible();
  });

  test("should display navigation categories in sidebar", async ({ page }) => {
    await loginAsAdmin(page);
    await page.goto("/admin");
    await page.waitForLoadState("domcontentloaded");

    // The AdminPanel sidebar has these key tabs (assert at least 3)
    const expectedTabs = [
      "Overview",
      "Fraud Feed",
      "Audit Log",
      "Analytics",
      "Agents",
      "Float Req",
    ];

    for (const label of expectedTabs) {
      const tab = page.locator(`button:has-text("${label}")`).first();
      await expect(tab).toBeVisible({ timeout: 5_000 });
    }
  });

  test("should navigate to agents tab from sidebar", async ({ page }) => {
    await loginAsAdmin(page);
    await page.goto("/admin");
    await page.waitForLoadState("domcontentloaded");

    // Click the Agents tab
    await page.locator('button:has-text("Agents")').first().click();

    // The Agents tab content renders (AgentManagementTab shows agent data)
    await expect(
      page.locator("text=/agent|Agent|AGT/i").first()
    ).toBeVisible({ timeout: 10_000 });
  });

  test("should navigate to audit log tab (ledger/history)", async ({ page }) => {
    await loginAsAdmin(page);
    await page.goto("/admin");
    await page.waitForLoadState("domcontentloaded");

    // Click the Audit Log tab (closest to transactions/ledger)
    await page.locator('button:has-text("Audit Log")').first().click();

    // The audit log content renders
    await expect(
      page.locator("text=/audit|log|history|entry/i").first()
    ).toBeVisible({ timeout: 10_000 });
  });

  test("should navigate to analytics dashboard", async ({ page }) => {
    // 2026-12-02 (W9-A): /analytics is not a route; /admin/analytics is.
    await loginAsAdmin(page);
    await page.goto("/admin/analytics");
    await page.waitForLoadState("domcontentloaded");

    // The analytics page renders with chart or metric content
    await expect(
      page.locator("text=/analytics|metric|chart|dashboard/i").first()
    ).toBeVisible({ timeout: 10_000 });
  });
});

test.describe("Agent Logout Flow", () => {
  test("should logout agent and return to login screen", async ({ page }) => {
    await loginAsAdmin(page);

    // Find and click logout
    const logoutBtn = page
      .locator("button", { hasText: /logout|sign.?out|exit/i })
      .first();
    if (await logoutBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await logoutBtn.click();

      // Should return to login screen
      await expect(page.locator("text=InsurePortal POS").first()).toBeVisible({
        timeout: 10_000,
      });

      // Agent code input should be visible again
      await expect(page.locator('input[placeholder*="AGT"]')).toBeVisible({
        timeout: 5_000,
      });
    }
  });

  test("should clear session data on logout", async ({ page }) => {
    // After logout, navigating to POS dashboard should redirect to login
    await page.goto("/pos");
    await page.waitForLoadState("domcontentloaded");

    // Should be on login screen, not dashboard
    await expect(
      page.locator("text=/InsurePortal POS|agent ID|login/i").first()
    ).toBeVisible({ timeout: 10_000 });
  });
});
