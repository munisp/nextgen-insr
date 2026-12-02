/**
 * gnnFraudClient.test.ts — GNN fraud client timeout/degrade semantics.
 * 2026-12-02 W17-B
 */
import { describe, it, expect, vi } from "vitest";
import { gnnFraudScore, gnnFraudHealth } from "../../../server/lib/gnnFraudClient";

describe("gnnFraudClient timeout/degrade semantics", () => {
  it("throws UNAVAILABLE on unreachable service", async () => {
    vi.stubEnv("GNN_FRAUD_SERVICE_URL", "http://localhost:19999");
    vi.stubEnv("GNN_FRAUD_TIMEOUT_MS", "200");
    await expect(
      gnnFraudScore({ entityRefs: ["C-001"], tenantId: "t-1" })
    ).rejects.toThrowError(/UNAVAILABLE|gnn_fraud_unavailable/);
    vi.unstubAllEnvs();
  });

  it("returns degraded signal when GNN_FRAUD_DEGRADE=true and timeout", async () => {
    vi.stubEnv("GNN_FRAUD_SERVICE_URL", "http://localhost:19999");
    vi.stubEnv("GNN_FRAUD_TIMEOUT_MS", "100");
    vi.stubEnv("GNN_FRAUD_DEGRADE", "true");
    const result = await gnnFraudScore({ entityRefs: ["C-001"], tenantId: "t-1" });
    expect(result.degraded).toBe(true);
    expect(result.status).toBe("DEGRADED");
    expect(result.fraudScore).toBe(0);
    vi.unstubAllEnvs();
  });

  it("health returns down for dead port", async () => {
    vi.stubEnv("GNN_FRAUD_SERVICE_URL", "http://localhost:19999");
    const health = await gnnFraudHealth();
    expect(health.status).toBe("down");
    vi.unstubAllEnvs();
  });
});
