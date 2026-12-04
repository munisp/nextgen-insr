/**
 * w37Beachhead.test.ts — 2026-12-04 (W37): pure-function coverage for the
 * usage-cover (sachet) pricing module. No DB — the math is deliberately
 * isolated in usageCoverPricing.ts so it is testable without PGlite.
 */
import { describe, expect, it } from "vitest";

import {
  computeSachetPremium,
  dailyLoadingFromFactors,
  priceDayCover,
  priceTripCover,
  premiumMatchesCaller,
} from "../usageCoverPricing";

const RATING = {
  basePremium: 36500, // ₦36,500/yr → exactly ₦100.00/day before loading
  premiumAfterFloor: 36500,
  version: 7,
  appliedFactors: [] as { factorType: string; factorKey: string; value: number }[],
};

describe("computeSachetPremium", () => {
  it("prices annual/365 exactly in whole kobo", () => {
    const r = computeSachetPremium(36500, 1, 1.0);
    expect(r.dailyRateKobo).toBe(10000); // ₦100.00
    expect(r.premiumKobo).toBe(10000);
  });

  it("multiplies by days", () => {
    const r = computeSachetPremium(36500, 7, 1.0);
    expect(r.premiumKobo).toBe(70000);
    expect(r.dailyRateKobo).toBe(10000);
  });

  it("floors the daily rate at 1 kobo (never zero)", () => {
    const r = computeSachetPremium(1, 5, 1.0); // ₦1/yr → 0.27 kobo/day
    expect(r.dailyRateKobo).toBe(1);
    expect(r.premiumKobo).toBe(5);
  });

  it("rejects invalid inputs", () => {
    expect(() => computeSachetPremium(0, 1, 1.0)).toThrow();
    expect(() => computeSachetPremium(-5, 1, 1.0)).toThrow();
    expect(() => computeSachetPremium(36500, 0, 1.0)).toThrow();
    expect(() => computeSachetPremium(36500, 31, 1.0)).toThrow();
    expect(() => computeSachetPremium(36500, 1.5, 1.0)).toThrow();
    expect(() => computeSachetPremium(36500, 1, 0)).toThrow();
  });
});

describe("dailyLoadingFromFactors", () => {
  it("defaults to 1.0 when no usage_cover factor exists", () => {
    expect(dailyLoadingFromFactors([])).toBe(1.0);
    expect(
      dailyLoadingFromFactors([{ factorType: "telematics", factorKey: "score", value: 0.9 }])
    ).toBe(1.0);
  });

  it("applies in-band loading", () => {
    expect(
      dailyLoadingFromFactors([{ factorType: "usage_cover", factorKey: "daily_loading", value: 1.5 }])
    ).toBe(1.5);
  });

  it("accepts band edges 0.5 and 3.0", () => {
    expect(
      dailyLoadingFromFactors([{ factorType: "usage_cover", factorKey: "daily_loading", value: 0.5 }])
    ).toBe(0.5);
    expect(
      dailyLoadingFromFactors([{ factorType: "usage_cover", factorKey: "daily_loading", value: 3.0 }])
    ).toBe(3.0);
  });

  it("ignores out-of-band loading fail-closed to 1.0", () => {
    expect(
      dailyLoadingFromFactors([{ factorType: "usage_cover", factorKey: "daily_loading", value: 0.1 }])
    ).toBe(1.0);
    expect(
      dailyLoadingFromFactors([{ factorType: "usage_cover", factorKey: "daily_loading", value: 99 }])
    ).toBe(1.0);
    expect(
      dailyLoadingFromFactors([
        { factorType: "usage_cover", factorKey: "daily_loading", value: Number.NaN },
      ])
    ).toBe(1.0);
  });
});

describe("priceDayCover", () => {
  it("carries rating provenance", () => {
    const p = priceDayCover(RATING, 3);
    expect(p.premiumKobo).toBe(30000);
    expect(p.daysPriced).toBe(3);
    expect(p.ratingTableVersion).toBe(7);
    expect(p.dailyLoading).toBe(1.0);
  });

  it("applies loading from the rating factors", () => {
    const p = priceDayCover(
      { ...RATING, appliedFactors: [{ factorType: "usage_cover", factorKey: "daily_loading", value: 2 }] },
      1
    );
    expect(p.dailyRateKobo).toBe(20000);
    expect(p.premiumKobo).toBe(20000);
  });
});

describe("priceTripCover", () => {
  const t0 = new Date("2026-12-04T08:00:00Z");

  it("prices sub-day trips as exactly one day", () => {
    const p = priceTripCover(RATING, t0, new Date(t0.getTime() + 4 * 3600 * 1000));
    expect(p.daysPriced).toBe(1);
    expect(p.premiumKobo).toBe(10000);
  });

  it("rounds partial days up (ceil)", () => {
    const p = priceTripCover(RATING, t0, new Date(t0.getTime() + 26 * 3600 * 1000));
    expect(p.daysPriced).toBe(2);
    expect(p.premiumKobo).toBe(20000);
  });

  it("clamps long trips at 30 days", () => {
    const p = priceTripCover(RATING, t0, new Date(t0.getTime() + 90 * 24 * 3600 * 1000));
    expect(p.daysPriced).toBe(30);
    expect(p.premiumKobo).toBe(300000);
  });

  it("rejects inverted trip windows", () => {
    expect(() => priceTripCover(RATING, t0, t0)).toThrow();
    expect(() => priceTripCover(RATING, t0, new Date(t0.getTime() - 1000))).toThrow();
  });
});

describe("premiumMatchesCaller", () => {
  it("accepts an absent caller amount (no confirmation given)", () => {
    expect(premiumMatchesCaller(10000, undefined)).toBe(true);
  });

  it("accepts exact and one-kobo-tolerance matches", () => {
    expect(premiumMatchesCaller(10000, 100)).toBe(true);
    expect(premiumMatchesCaller(10000, 100.01)).toBe(true);
    expect(premiumMatchesCaller(10000, 99.99)).toBe(true);
  });

  it("rejects mismatched caller amounts", () => {
    expect(premiumMatchesCaller(10000, 99)).toBe(false);
    expect(premiumMatchesCaller(10000, 101)).toBe(false);
    expect(premiumMatchesCaller(10000, 0)).toBe(false);
  });
});
