/**
 * 2026-12-04 (W42): AG website product-parity seeds — pure unit tests.
 *
 * Pins the contracts of agWebsiteProducts.ts: the four website-advertised
 * products are present with valid specs, the NAICOM-regulated MOT-TP flat
 * tariff constant is the 2023-revision ₦15,000, flat-tariff floor math is
 * correct, and the validator catches malformed specs (bad codes, duplicate
 * codes, non-positive rates/premiums, inverted coverage bounds).
 */

import { describe, expect, it } from "vitest";

import {
  AG_WEBSITE_PRODUCTS,
  MOT_TP_FLAT_PREMIUM_KOBO,
  MOT_TP_NOMINAL_RATE,
  MOT_TP_PRODUCT_CODE,
  computeFlatTariffPremium,
  validateAgProductSpecs,
  type AgProductSpec,
} from "../agWebsiteProducts";

describe("AG website product spec", () => {
  it("covers all four missing website product lines", () => {
    const codes = AG_WEBSITE_PRODUCTS.map((p) => p.productCode);
    expect(codes).toContain("BLD-LIAB-001"); // Builders Liability
    expect(codes).toContain("MAR-HULL-001"); // Marine Hull & Vessel
    expect(codes).toContain("HH-STD-001");   // Householder
    expect(codes).toContain("TRV-STD-001");  // Travel
    expect(AG_WEBSITE_PRODUCTS).toHaveLength(4);
  });

  it("shipped spec passes its own validator (no seed-time throw)", () => {
    expect(validateAgProductSpecs(AG_WEBSITE_PRODUCTS)).toHaveLength(0);
  });

  it("coverage types match the platform enum values", () => {
    const valid = new Set(["liability", "marine", "property", "travel", "motor"]);
    for (const p of AG_WEBSITE_PRODUCTS) expect(valid.has(p.coverageType)).toBe(true);
  });

  it("builders liability uses the liability coverage class", () => {
    expect(AG_WEBSITE_PRODUCTS.find((p) => p.productCode === "BLD-LIAB-001")?.coverageType).toBe("liability");
  });
});

describe("MOT-TP regulated flat tariff", () => {
  it("floor is the NAICOM 2023-revision ₦15,000 (kobo)", () => {
    expect(MOT_TP_FLAT_PREMIUM_KOBO).toBe(1_500_000);
    expect(MOT_TP_PRODUCT_CODE).toBe("MOT-TP");
  });

  it("flat premium: floor dominates any realistic sum insured", () => {
    // Even a ₦50M vehicle value × nominal rate is far below the floor.
    expect(computeFlatTariffPremium(5_000_000_000, MOT_TP_NOMINAL_RATE, MOT_TP_FLAT_PREMIUM_KOBO)).toBe(1_500_000);
    expect(computeFlatTariffPremium(0, MOT_TP_NOMINAL_RATE, MOT_TP_FLAT_PREMIUM_KOBO)).toBe(1_500_000);
  });

  it("flat premium: an absurd sum insured above the floor is not suppressed", () => {
    // ₦2B × 0.000001 = ₦2,000 < floor; ₦3T × rate = ₦3,000,000 > floor → passes through.
    expect(computeFlatTariffPremium(3_000_000_000_000, MOT_TP_NOMINAL_RATE, MOT_TP_FLAT_PREMIUM_KOBO)).toBe(3_000_000);
  });
});

describe("validateAgProductSpecs", () => {
  const good: AgProductSpec = { ...AG_WEBSITE_PRODUCTS[0] };

  it("rejects a duplicate product code", () => {
    const errs = validateAgProductSpecs([good, { ...good }]);
    expect(errs.some((e) => e.includes("duplicate"))).toBe(true);
  });

  it("rejects a malformed product code", () => {
    const errs = validateAgProductSpecs([{ ...good, productCode: "bad code!" }]);
    expect(errs.some((e) => e.includes("bad code format"))).toBe(true);
  });

  it("rejects a non-positive base rate", () => {
    expect(validateAgProductSpecs([{ ...good, baseRate: 0 }]).length).toBeGreaterThan(0);
    expect(validateAgProductSpecs([{ ...good, baseRate: 1.5 }]).length).toBeGreaterThan(0);
  });

  it("rejects inverted coverage bounds", () => {
    const errs = validateAgProductSpecs([{ ...good, maxCoverageKobo: good.minPremiumKobo - 1 }]);
    expect(errs.some((e) => e.includes("maxCoverage"))).toBe(true);
  });
});
