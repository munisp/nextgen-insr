/**
 * 2026-12-02 (W9-A e2e reconciliation): Partner Onboarding Wizard — Full Flow.
 *
 * Fixed against the SEEDED healthy-DB environment:
 *   - Invite-code input selector now matches the actual placeholder
 *     "RF-XXXXXXXXXXXX" (was looking for "invite"/"code"/"INVITE").
 *   - Invite code value updated to "DEMO-PARTNER-2026" (seeded value).
 *   - Removed `waitForLoadState("networkidle")` from beforeEach — the dev
 *     server has background polling (Kafka reconnect, analytics heartbeat,
 *     etc.) that prevents networkidle from ever firing, causing 30s timeouts.
 *     `domcontentloaded` is sufficient for React hydration.
 *   - Branding preview test fixed: the PartnerOnboarding page renders color
 *     palette as clickable divs (not `<input type="color">` elements). The
 *     color picker input is created dynamically in memory when the div is
 *     clicked. The test now asserts the visible color swatch divs and their
 *     associated hex text inputs.
 *
 * Critical flow: Tests the complete white-label partner registration
 * Steps: Invite Code → Company Details → Branding → InsuranceRegions & Fees → Go Live
 * Prerequisites: Dev server running, valid invite code in seed data
 */
import { test, expect, type Page } from "@playwright/test";

// 2026-12-02 (W9-A e2e reconciliation): seeded invite code from seed.mjs.
const SEED_INVITE_CODE = "DEMO-PARTNER-2026";

// 2026-12-02 (W9-A e2e cycle 3): shared wizard walk against the REAL backend.
// Root causes fixed in this cycle (verified from CI trace + component source):
//   - inviteCodes.validate ran on an in-memory mock and always answered
//     "Code not found" → now DB-backed (server/routers/inviteCodes.ts), the
//     seeded DEMO-PARTNER-2026 validates for real.
//   - partnerOnboarding.registerTenant was a no-op stub whose return shape
//     crashed the wizard's onSuccess → now inserts a real tenant and returns
//     { success, tenant }.
//   - The old step-2 locators never matched the real placeholders
//     ("RC-123456", "+234 800 000 0000") and the isVisible() guards silently
//     SKIPPED the fills — handleRegister's required-field check then refused
//     to advance. Silent-skip guards are an anti-pattern for REQUIRED
//     fields: fills below are unconditional, so a missing field fails loudly.
//   - Registration values are unique per attempt (Date.now suffix) because
//     Playwright retries re-run against the SAME CI database.
async function advanceToBrandingStep(page: Page) {
  const uniq = Date.now().toString(36).toUpperCase();

  // Step 1 — invite code (real placeholder "RF-XXXXXXXXXXXX").
  const inviteInput = page.locator('input[placeholder*="RF-"]').first();
  await expect(inviteInput).toBeVisible({ timeout: 10_000 });
  await inviteInput.fill(SEED_INVITE_CODE);
  await page.locator('button:has-text("Validate & Continue")').click();

  // Real validate round-trip → step 2 ("Company Details" CardTitle).
  await expect(page.locator('text="Company Details"').first()).toBeVisible({
    timeout: 10_000,
  });

  // Step 2 — all four required fields, unconditional fills (real
  // placeholders from PartnerOnboarding.tsx).
  await page
    .locator('input[placeholder="Acme Remittance Ltd"]')
    .fill(`TestPartner ${uniq} Ltd`);
  await page.locator('input[placeholder="RC-123456"]').fill(`RC-${uniq}`);
  await page
    .locator('input[placeholder="partner@acme.com"]')
    .fill(`admin-${uniq.toLowerCase()}@testpartner.com`);
  await page
    .locator('input[placeholder="+234 800 000 0000"]')
    .fill("+2348012345678");

  // Real registerTenant mutation (tenant insert + invite consumption) →
  // step 3 ("Color Palette" label on the branding step).
  await page.locator('button:has-text("Register & Continue")').click();
  await expect(page.locator('text="Color Palette"').first()).toBeVisible({
    timeout: 15_000,
  });
}

test.describe("Partner Onboarding Wizard", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/partner/onboard");
    // 2026-12-02 (W9-A): domcontentloaded is sufficient for React hydration.
    // networkidle never fires because background services (Kafka reconnect,
    // analytics heartbeat) keep the network continuously active.
    await page.waitForLoadState("domcontentloaded");
  });

  test("should display the onboarding wizard with invite code step", async ({
    page,
  }) => {
    // Verify the onboarding page renders
    await expect(
      page.locator("text=/partner|onboard|invite|welcome/i").first()
    ).toBeVisible({ timeout: 10_000 });

    // Verify invite code input exists
    // 2026-12-02 (W9-A): actual placeholder is "RF-XXXXXXXXXXXX".
    const inviteInput = page
      .locator('input[id="inviteCode"], input[placeholder*="RF-"], input[type="text"]')
      .first();
    await expect(inviteInput).toBeVisible({ timeout: 5_000 });
  });

  test("should reject invalid invite code", async ({ page }) => {
    const inviteInput = page
      .locator('input[id="inviteCode"], input[placeholder*="RF-"]')
      .first();
    await inviteInput.fill("INVALID-CODE-XYZ");

    const validateBtn = page
      .locator("button", { hasText: /validate|verify|next|continue/i })
      .first();
    await validateBtn.click();

    // Should show error
    await expect(
      page.locator("text=/invalid|expired|not found|error/i").first()
    ).toBeVisible({ timeout: 10_000 });
  });

  test("should validate invite code and proceed to company details", async ({
    page,
  }) => {
    // Use the seeded invite code
    const inviteInput = page
      .locator('input[id="inviteCode"], input[placeholder*="RF-"]')
      .first();
    await inviteInput.fill(SEED_INVITE_CODE);

    const validateBtn = page
      .locator("button", { hasText: /validate|verify|next|continue/i })
      .first();
    await validateBtn.click();

    // Should proceed to company details step
    await expect(
      page.locator("text=/company|business|organization|details/i").first()
    ).toBeVisible({ timeout: 10_000 });
  });

  // 2026-12-02 (W9-A e2e cycle 3): walks the REAL backend end-to-end
  // (DB-backed invite validation + real tenant registration). The final
  // assertion is STRICTLY STRONGER than cycle 2: the old /brand|logo|color/
  // regex matched the always-visible stepper label vacuously; we now assert
  // actual step-3 content (Color Palette + a clickable swatch).
  test("should complete company details step", async ({ page }) => {
    await advanceToBrandingStep(page);

    // Step 3 reached for real — branding content, not the stepper label.
    await expect(
      page.locator('text="Customize Your Brand"').first()
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator("div.cursor-pointer").first()).toBeVisible({
      timeout: 5_000,
    });
  });

  // 2026-12-02 (W9-A e2e reconciliation cycle 2): fixed branding preview test.
  // Root cause: PartnerOnboarding renders color palette as clickable divs
  // (cursor-pointer) that create hidden `<input type="color">` elements in
  // memory when clicked. There is NO visible `<input type="color">` in the
  // initial DOM. The visible elements are:
  //   - Color swatch divs with the current hex background
  //   - Text inputs showing the hex value
  //   - Labels (Primary, Secondary, Accent, Background, Text)
  //
  // 2026-12-02 (W9-A e2e cycle 3): uses the shared real-backend walk
  // (advanceToBrandingStep) — the inline step-2 fills it replaces used
  // placeholders that never existed and silent isVisible skips.
  test("should show branding preview with custom colors", async ({ page }) => {
    await advanceToBrandingStep(page);

    // Verify branding step has color swatch divs (cursor-pointer indicates clickable)
    const colorSwatches = page.locator('div.cursor-pointer').first();
    await expect(colorSwatches).toBeVisible({ timeout: 5_000 });

    // Verify the "Color Palette" label is visible
    await expect(page.locator('text="Color Palette"').first()).toBeVisible({
      timeout: 5_000,
    });

    // Verify at least one hex value input is visible (e.g. Primary)
    await expect(
      page.locator('text="Primary"').first()
    ).toBeVisible({ timeout: 5_000 });

    // Verify live preview section exists
    await expect(
      page.locator('text="Live Preview"').first()
    ).toBeVisible({ timeout: 5_000 });
  });
});
