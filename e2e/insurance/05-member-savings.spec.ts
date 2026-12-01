/**
 * 2026-12-01 (W9-A): Insurance golden path — member savings account.
 *
 * Navigates to /member/savings and asserts the savings summary renders
 * (account header, navigation). The deposit/withdraw actions are deferred
 * by the product team; this spec verifies the honest read-only surface.
 */
import { test, expect } from "@playwright/test";

test.describe("Member savings — read-only summary", () => {
  test("savings page renders with MemberLayout and account header", async ({
    page,
  }) => {
    await page.goto("/member/savings");

    // Member portal nav is visible
    await expect(page.locator("text=Member Portal").first()).toBeVisible();

    // Savings heading or section exists
    await expect(page.locator("text=Savings Account").first()).toBeVisible();

    // Signed-in user is shown
    await expect(page.locator("text=Signed in as").first()).toBeVisible();
  });

  test("deposit and withdraw buttons are NOT present (honest UI gap)", async ({
    page,
  }) => {
    await page.goto("/member/savings");

    const deposit = page.getByRole("button", { name: /Deposit/i });
    const withdraw = page.getByRole("button", { name: /Withdraw/i });

    await expect(deposit).toHaveCount(0);
    await expect(withdraw).toHaveCount(0);
  });
});
