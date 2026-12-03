/**
 * w35ProductPacks.test.ts — 2026-12-04 (W35): pure-function coverage for
 * the product-pack modules (no DB).
 */
import { describe, expect, it } from "vitest";

import { loadFxTable, sourceMinorToNairaKobo } from "../diasporaRail";
import { loadParametricClusters } from "../parametricTriggers";
import { concentrationCapPct } from "../partnerConcentration";

describe("diasporaRail FX", () => {
  it("converts source minor units to naira kobo", () => {
    const fx = loadFxTable('{"USD":1550.00}');
    // $15.00 -> ₦23,250.00 -> 2,325,000 kobo
    expect(sourceMinorToNairaKobo(1500, "USD", fx)).toBe(2_325_000);
  });

  it("fails closed on unknown currency", () => {
    const fx = loadFxTable('{"USD":1550.00}');
    expect(() => sourceMinorToNairaKobo(1500, "EUR", fx)).toThrow(/No FX rate/);
  });

  it("fails closed on missing config", () => {
    expect(() => loadFxTable(undefined)).toThrow(/required/);
    expect(() => loadFxTable('{"USD":-5}')).toThrow(/malformed/);
  });
});

describe("parametricTriggers cluster loader", () => {
  it("loads only well-formed clusters", () => {
    const clusters = loadParametricClusters(JSON.stringify([
      { code: "lagos_makoko", lat: 6.49, lon: 3.39, productCode: "STALL_STOCK", rainMmThreshold: 50 },
      { code: "bad", lat: NaN, lon: 3.39, productCode: "X", rainMmThreshold: 50 },
      { code: "neg", lat: 6.5, lon: 3.4, productCode: "X", rainMmThreshold: -1 },
    ]));
    expect(clusters.map((c) => c.code)).toEqual(["lagos_makoko"]);
  });

  it("empty/invalid config arms nothing", () => {
    expect(loadParametricClusters(undefined)).toEqual([]);
    expect(loadParametricClusters("not json")).toEqual([]);
  });
});

describe("partnerConcentration cap config", () => {
  it("defaults to 25%", () => {
    delete process.env.PARTNER_CONCENTRATION_CAP_PCT;
    expect(concentrationCapPct()).toBe(25);
  });

  it("honours a valid override and rejects nonsense", () => {
    process.env.PARTNER_CONCENTRATION_CAP_PCT = "30";
    expect(concentrationCapPct()).toBe(30);
    process.env.PARTNER_CONCENTRATION_CAP_PCT = "150";
    expect(concentrationCapPct()).toBe(25);
    delete process.env.PARTNER_CONCENTRATION_CAP_PCT;
  });
});
