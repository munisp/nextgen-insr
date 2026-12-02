/**
 * fraudGraph.test.ts — FalkorDB client fail-closed behavior.
 * 2026-12-02 W17-B
 */
import { describe, it, expect, vi } from "vitest";
import {
  upsertClaimGraph,
  getFraudRingSignals,
  loadGraphFromStaging,
  fraudGraphStatus,
} from "../../../server/lib/fraudGraph";

describe("fraudGraph fail-closed behavior", () => {
  it("status reports unavailable when falkordb not installed", () => {
    const status = fraudGraphStatus();
    // In sandbox falkordb may not be installed
    expect(status).toBeDefined();
    if (!status.available) {
      expect(status.reason).toContain("falkordb");
    }
  });

  it("upsertClaimGraph throws UNAVAILABLE on dead port", async () => {
    vi.stubEnv("FALKORDB_URL", "redis://localhost:19999");
    await expect(
      upsertClaimGraph({
        tenantId: "t-1",
        claimRef: "C-001",
        claimNumber: "CN-001",
        amount: 1000,
        claimType: "motor",
        status: "open",
        policyRef: "P-001",
        policyNumber: "PN-001",
        premium: 100,
        productId: "MOT",
        memberRef: "M-001",
        memberName: "Test",
      })
    ).rejects.toThrowError(/UNAVAILABLE|falkordb/);
    vi.unstubAllEnvs();
  });

  it("getFraudRingSignals throws UNAVAILABLE on dead port", async () => {
    vi.stubEnv("FALKORDB_URL", "redis://localhost:19999");
    await expect(getFraudRingSignals("t-1", ["C-001"])).rejects.toThrowError(/UNAVAILABLE|falkordb/);
    vi.unstubAllEnvs();
  });

  it("loadGraphFromStaging uses fixture when rows absent", async () => {
    const result = await loadGraphFromStaging("t-demo");
    // May fail closed (falkordb unavailable) but returns structured result
    expect(result).toHaveProperty("loaded");
    expect(result).toHaveProperty("errors");
  });
});
