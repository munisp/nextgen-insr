import { describe, it, expect } from "vitest";
import { resolveCompressionTier } from "../imageCompress";

/**
 * 2026-12-02 W18: Image compression tier decision tests.
 * Pure function — no canvas or DOM required.
 * GPS EXIF parsing was removed (R-3 honest shrink) because the RATIONAL-array
 * parser produced garbage coordinates for real JPEGs. Canvas re-encode strips
 * all EXIF including GPS; orientation is handled via canvas transform.
 */

describe("resolveCompressionTier", () => {
  it("should return saveData tier when saveData is true regardless of effectiveType", () => {
    const tier = resolveCompressionTier("4g", true);
    expect(tier.quality).toBe(0.4);
    expect(tier.maxDim).toBe(1200);
    expect(tier.targetKib).toBe(300);
  });

  it("should return 4g tier for 4g without saveData", () => {
    const tier = resolveCompressionTier("4g", false);
    expect(tier.quality).toBe(0.8);
    expect(tier.maxDim).toBe(1600);
    expect(tier.targetKib).toBe(500);
  });

  it("should return 3g tier for 3g", () => {
    const tier = resolveCompressionTier("3g", false);
    expect(tier.quality).toBe(0.6);
    expect(tier.maxDim).toBe(1400);
    expect(tier.targetKib).toBe(400);
  });

  it("should return 2g tier for 2g", () => {
    const tier = resolveCompressionTier("2g", false);
    expect(tier.quality).toBe(0.4);
    expect(tier.maxDim).toBe(1200);
    expect(tier.targetKib).toBe(300);
  });

  it("should return 2g tier for slow-2g", () => {
    const tier = resolveCompressionTier("slow-2g", false);
    expect(tier.quality).toBe(0.4);
    expect(tier.maxDim).toBe(1200);
    expect(tier.targetKib).toBe(300);
  });

  it("should return 4g tier as default for unknown effectiveType", () => {
    const tier = resolveCompressionTier("wifi", false);
    expect(tier.quality).toBe(0.8);
    expect(tier.maxDim).toBe(1600);
  });

  it("should target <=300KB on 2G (the critical market constraint)", () => {
    const tier = resolveCompressionTier("2g", false);
    expect(tier.targetKib).toBeLessThanOrEqual(300);
    expect(tier.quality).toBeLessThanOrEqual(0.4);
    expect(tier.maxDim).toBeLessThanOrEqual(1200);
  });
});
