/**
 * w45QuotaShareGiveback.test.ts — 2026-12-05 (W45): vitest assertions for
 *   W45a quotaShareCession — fixed-percentage cession + treaty capacity;
 *   W45b communityGiveback — giveback pool economics from real books.
 * Both modules are pure; no mocks. Money is exact-kobo: ceded = floor,
 * retained = exact complement (ceded + retained === total, always).
 */

import { describe, expect, it } from "vitest";

import {
  computeQuotaShareCession,
  checkTreatyCapacity,
} from "../quotaShareCession";
import { computeGiveback, GIVEBACK_MAX_EXPENSE_RATIO_BPS } from "../communityGiveback";

describe("W45a computeQuotaShareCession", () => {
  it("40% split reconciles exactly (ceded + retained === total)", () => {
    const r = computeQuotaShareCession({
      premiumKobo: 24_000_000, // ₦240,000
      sumInsuredKobo: 1_250_000_000, // ₦12.5M
      cessionPercentage: 40,
    });
    expect(r.cededPremiumKobo).toBe(9_600_000);
    expect(r.retainedPremiumKobo).toBe(14_400_000);
    expect(r.cededPremiumKobo + r.retainedPremiumKobo).toBe(24_000_000);
    expect(r.cededSumInsuredKobo).toBe(500_000_000);
    expect(r.cededSumInsuredKobo + r.retainedSumInsuredKobo).toBe(1_250_000_000);
  });

  it("floor-ceded on odd amounts — never rounds the reinsurer up", () => {
    const r = computeQuotaShareCession({
      premiumKobo: 101, // 101 kobo × 40% = 40.4 → floor 40
      sumInsuredKobo: 103,
      cessionPercentage: 40,
    });
    expect(r.cededPremiumKobo).toBe(40);
    expect(r.retainedPremiumKobo).toBe(61);
    expect(r.cededSumInsuredKobo).toBe(41);
    expect(r.retainedSumInsuredKobo).toBe(62);
  });

  it("100% cession is valid (full cession)", () => {
    const r = computeQuotaShareCession({
      premiumKobo: 1_000, sumInsuredKobo: 2_000, cessionPercentage: 100,
    });
    expect(r.cededPremiumKobo).toBe(1_000);
    expect(r.retainedPremiumKobo).toBe(0);
  });

  it("percentage 0 throws — fail-loud, never clamped", () => {
    expect(() =>
      computeQuotaShareCession({ premiumKobo: 100, sumInsuredKobo: 100, cessionPercentage: 0 })
    ).toThrow();
  });

  it("percentage > 100 throws", () => {
    expect(() =>
      computeQuotaShareCession({ premiumKobo: 100, sumInsuredKobo: 100, cessionPercentage: 101 })
    ).toThrow();
  });

  it("negative premium throws — never silently abs()'d", () => {
    expect(() =>
      computeQuotaShareCession({ premiumKobo: -1, sumInsuredKobo: 100, cessionPercentage: 40 })
    ).toThrow();
  });
});

describe("W45a checkTreatyCapacity", () => {
  it("null limit = unlimited (fits, null headroom)", () => {
    expect(checkTreatyCapacity({ cessionLimitKobo: null, alreadyCededKobo: 0, newCededKobo: 10_000 }))
      .toEqual({ fits: true, headroomKobo: null });
  });

  it("cession inside capacity fits with positive headroom", () => {
    const c = checkTreatyCapacity({
      cessionLimitKobo: 1_000_000, alreadyCededKobo: 700_000, newCededKobo: 200_000,
    });
    expect(c.fits).toBe(true);
    expect(c.headroomKobo).toBe(100_000);
  });

  it("cession exactly filling capacity fits (boundary is inclusive)", () => {
    const c = checkTreatyCapacity({
      cessionLimitKobo: 1_000_000, alreadyCededKobo: 700_000, newCededKobo: 300_000,
    });
    expect(c.fits).toBe(true);
    expect(c.headroomKobo).toBe(0);
  });

  it("cession 1 kobo over capacity is rejected — no silent over-commitment", () => {
    const c = checkTreatyCapacity({
      cessionLimitKobo: 1_000_000, alreadyCededKobo: 700_000, newCededKobo: 300_001,
    });
    expect(c.fits).toBe(false);
    expect(c.headroomKobo).toBe(-1);
  });
});

describe("W45b computeGiveback", () => {
  it("healthy period: pool = premiums − claims − reserves − expense allowance", () => {
    const r = computeGiveback({
      premiumsCollectedKobo: 100_000_000, // ₦1M
      claimsPaidKobo: 30_000_000, // ₦300k
      reservesHeldKobo: 10_000_000, // ₦100k
      expenseRatioBps: 2500, // 25% → ₦250k allowance
    });
    expect(r.expenseAllowanceKobo).toBe(25_000_000);
    expect(r.poolKobo).toBe(35_000_000);
    expect(r.isLossMaking).toBe(false);
    expect(r.lossRatioBps).toBe(3000); // 30%
  });

  it("loss-making period floors the pool at 0 and flags isLossMaking", () => {
    const r = computeGiveback({
      premiumsCollectedKobo: 10_000_000,
      claimsPaidKobo: 20_000_000,
      reservesHeldKobo: 5_000_000,
      expenseRatioBps: 2500,
    });
    expect(r.poolKobo).toBe(0);
    expect(r.isLossMaking).toBe(true);
  });

  it("zero premiums yields null loss ratio — never divides by zero", () => {
    const r = computeGiveback({
      premiumsCollectedKobo: 0, claimsPaidKobo: 0, reservesHeldKobo: 0, expenseRatioBps: 2500,
    });
    expect(r.lossRatioBps).toBeNull();
    expect(r.poolKobo).toBe(0);
    expect(r.isLossMaking).toBe(false);
  });

  it("negative input throws — fail-loud", () => {
    expect(() =>
      computeGiveback({
        premiumsCollectedKobo: -1, claimsPaidKobo: 0, reservesHeldKobo: 0, expenseRatioBps: 2500,
      })
    ).toThrow();
  });

  it("expense ratio above the sanity ceiling throws", () => {
    expect(() =>
      computeGiveback({
        premiumsCollectedKobo: 100, claimsPaidKobo: 0, reservesHeldKobo: 0,
        expenseRatioBps: GIVEBACK_MAX_EXPENSE_RATIO_BPS + 1,
      })
    ).toThrow();
  });

  it("expense ratio exactly at ceiling is valid", () => {
    const r = computeGiveback({
      premiumsCollectedKobo: 10_000, claimsPaidKobo: 0, reservesHeldKobo: 0,
      expenseRatioBps: GIVEBACK_MAX_EXPENSE_RATIO_BPS,
    });
    expect(r.expenseAllowanceKobo).toBe(10_000);
    expect(r.poolKobo).toBe(0);
  });
});
