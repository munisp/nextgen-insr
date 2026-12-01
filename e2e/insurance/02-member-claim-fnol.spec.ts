/**
 * 2026-12-02 (W9-A e2e reconciliation): Insurance golden path — member claim
 * FNOL filing. Rewritten against the SEEDED healthy-DB environment.
 *
 * The dev-auth bypass creates fallback user id=1, and seed.mjs creates
 * customer id=1 (Emeka Okafor) with policy POL-2026-0001 and claim
 * CLM-2026-0001. The memberClaims.myClaims query therefore returns REAL
 * rows — the spec asserts those rows, never an error state.
 *
 * Honest-error coverage is provided via deterministic client-side network
 * fault injection (route interception aborting the trpc call BEFORE page
 * navigation) — this is a legitimate Playwright pattern, not a server mock.
 */
import { test, expect } from "@playwright/test";

test.describe("Member claim FNOL — journey + honest blocker", () => {
  test("MemberLayout renders and claims section is reachable", async ({
    page,
  }) => {
    await page.goto("/member/claims");

    // Member portal nav renders (MemberLayout is present regardless of DB)
    await expect(page.locator("body")).toContainText("Member Portal", {
      timeout: 5_000,
    });

    // The Claims nav link is present
    await expect(page.locator('a[href="/member/claims"]').first()).toBeVisible();

    // The page heading "My Claims" is rendered by MemberSection
    await expect(page.locator("body")).toContainText("My Claims");
  });

  test("form section renders with 'File a Claim' heading", async ({ page }) => {
    await page.goto("/member/claims");

    // The form section heading is visible
    await expect(page.locator("body")).toContainText("File a Claim", {
      timeout: 5_000,
    });

    // The explanatory text is visible
    await expect(page.locator("body")).toContainText(
      "Only active policies on your account can be claimed against."
    );
  });

  // 2026-12-02 (W9-A e2e reconciliation): rewritten from schema-less
  // "Unable to load data" assertion to REAL seeded-data assertion.
  // Seed.mjs creates:
  //   claim CLM-2026-0001 (claimantId=1, policyId=1, status=under_review,
  //   claimType=accident, claimedAmount=1500000.00).
  test("real seeded claim data is surfaced (not empty/error)", async ({
    page,
  }) => {
    await page.goto("/member/claims");

    // The seeded claim number is visible
    await expect(page.locator("body")).toContainText("CLM-2026-0001", {
      timeout: 5_000,
    });

    // The claim type is visible
    await expect(page.locator("body")).toContainText("accident");

    // The status badge is visible
    await expect(page.locator("body")).toContainText("under_review");

    // The claims table has at least one row (the seeded claim)
    const tableRows = page.locator("table tbody tr");
    await expect(tableRows.first()).toBeVisible({ timeout: 5_000 });
  });

  // 2026-12-02 (W9-A e2e cycle 3): honest-error assertion via deterministic
  // network-boundary fault injection, rewritten for httpBatchLink.
  //
  // Root cause of cycle-2 failure (verified from the CI playwright trace
  // 0-trace.network): the client batches tRPC calls — the REAL request URL was
  //   /api/trpc/memberInsights.nextBestActions,auth.me,memberClaims.myClaims,
  //   memberClaims.myPoliciesPicker?batch=1&input=...
  // so the `**/api/trpc/memberClaims.myClaims**` glob never matched (after
  // /api/trpc/ comes memberInsights..., not memberClaims...), the request
  // succeeded, and real seeded data rendered.
  //
  // Fix: intercept ALL /api/trpc/** traffic BEFORE navigation, let every
  // request reach the REAL server (route.fetch), then surgically replace ONLY
  // the memberClaims.myClaims element of the batch response array with a
  // tRPC-shaped INTERNAL_SERVER_ERROR. Sibling procedures (auth.me,
  // memberInsights.nextBestActions, myPoliciesPicker) keep their real
  // responses — exactly one query errors, matching what a real server-side
  // 500 for that procedure would produce. The component uses retry:false, so
  // the MemberError card ("Unable to load data") renders deterministically.
  test("honest error is surfaced when the network call fails", async ({
    page,
  }) => {
    const TARGET = "memberClaims.myClaims";
    await page.route("**/api/trpc/**", async route => {
      const url = new URL(route.request().url());
      const procs = url.pathname.split("/api/trpc/")[1]?.split(",") ?? [];
      const idx = procs.indexOf(TARGET);
      if (idx === -1) return route.continue();

      const resp = await route.fetch();
      let body: unknown;
      try {
        body = await resp.json();
      } catch {
        return route.fulfill({ response: resp });
      }
      if (!Array.isArray(body) || !body[idx]) {
        return route.fulfill({ response: resp });
      }
      body[idx] = {
        error: {
          json: {
            message: "injected fault (honest-error e2e)",
            code: -32603,
            data: {
              code: "INTERNAL_SERVER_ERROR",
              httpStatus: 500,
              path: TARGET,
            },
          },
        },
      };
      return route.fulfill({ response: resp, json: body });
    });

    await page.goto("/member/claims");

    // The honest error card renders with the expected heading
    await expect(page.locator("body")).toContainText("Unable to load data", {
      timeout: 10_000,
    });
  });
});
