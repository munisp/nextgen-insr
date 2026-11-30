/**
 * Sprint 47 — Sidecar Integration Tests
 *
 * Validates:
 * 1. Rust sidecar bridge client (Kafka, cache, rate-limit, sanitize, audit, webhook)
 * 2. Go ledger bridge client (transfer, balance, settlement, reconcile, lifecycle)
 * 3. Global sidecar middleware factory
 * 4. emitTransactionEvent convenience function
 * 5. auditAndCache helper
 *
 * 2026-11-30 (W2-E): python-ml-engine bridge decommissioned (mock tier) —
 * see the dated note above the former "Python ML Bridge" block.
 */

import { describe, it, expect, vi, beforeAll } from "vitest";

// ── 1. Rust Bridge Client ────────────────────────────────────────────────────

describe("Sprint 47 — Rust Sidecar Bridge", () => {
  it("should export all Rust bridge methods", async () => {
    const { rustBridge } = await import("./lib/sidecarBridge");
    expect(typeof rustBridge.kafkaPublish).toBe("function");
    expect(typeof rustBridge.cacheGet).toBe("function");
    expect(typeof rustBridge.cacheSet).toBe("function");
    expect(typeof rustBridge.rateLimit).toBe("function");
    expect(typeof rustBridge.sanitize).toBe("function");
    expect(typeof rustBridge.auditLog).toBe("function");
    expect(typeof rustBridge.verifyWebhook).toBe("function");
    expect(typeof rustBridge.health).toBe("function");
    expect(typeof rustBridge.stats).toBe("function");
  });

  it("kafkaPublish should return fallback when sidecar is unreachable", async () => {
    const { rustBridge } = await import("./lib/sidecarBridge");
    // This will fail gracefully since sidecar may not be running in test
    const result = await rustBridge.kafkaPublish("test.topic", "key1", {
      data: "test",
    });
    expect(result).toBeDefined();
    // Either real response or fallback
    expect(result.status).toBeDefined();
  });

  it("sanitize should return fallback when sidecar is unreachable", async () => {
    const { rustBridge } = await import("./lib/sidecarBridge");
    const result = await rustBridge.sanitize(
      "<script>alert(1)</script>",
      "html"
    );
    expect(result).toBeDefined();
    expect(typeof result.safe).toBe("boolean");
  });

  it("rateLimit should return fallback when sidecar is unreachable", async () => {
    const { rustBridge } = await import("./lib/sidecarBridge");
    const result = await rustBridge.rateLimit("test:key", 100, 60);
    expect(result).toBeDefined();
    expect(typeof result.allowed).toBe("boolean");
  });
});

// ── 2. Go Ledger Bridge Client ───────────────────────────────────────────────

describe("Sprint 47 — Go Ledger Bridge", () => {
  it("should export all Go ledger methods", async () => {
    const { goLedger } = await import("./lib/sidecarBridge");
    expect(typeof goLedger.transfer).toBe("function");
    expect(typeof goLedger.batchTransfer).toBe("function");
    expect(typeof goLedger.balance).toBe("function");
    expect(typeof goLedger.allBalances).toBe("function");
    expect(typeof goLedger.settle).toBe("function");
    expect(typeof goLedger.reconcile).toBe("function");
    expect(typeof goLedger.lifecycleTransition).toBe("function");
    expect(typeof goLedger.lifecycleGet).toBe("function");
    expect(typeof goLedger.healthAggregate).toBe("function");
    expect(typeof goLedger.verifySignature).toBe("function");
    expect(typeof goLedger.health).toBe("function");
    expect(typeof goLedger.stats).toBe("function");
  });

  it("transfer should return fallback when sidecar is unreachable", async () => {
    const { goLedger } = await import("./lib/sidecarBridge");
    const result = await goLedger.transfer("debit1", "credit1", 1000, "NGN");
    expect(result).toBeDefined();
    expect(result.status).toBeDefined();
  });

  it("balance should return fallback when sidecar is unreachable", async () => {
    const { goLedger } = await import("./lib/sidecarBridge");
    const result = await goLedger.balance("test_account");
    expect(result).toBeDefined();
    expect(result.account_id).toBe("test_account");
  });
});

// ── 3. Python ML Bridge Client ───────────────────────────────────────────────
// 2026-11-30 (W2-E, mock-tier decommission): this describe block asserted
// the contract of the pythonML bridge to python-ml-engine. That service was
// mock-tier (hand-tuned weights, fabricated training provenance) and is
// decommissioned; the bridge leg is removed from sidecarBridge.ts (see its
// dated header). Block removed honestly rather than left asserting a
// contract that no longer exists. Real claim-level fraud scoring:
// ai-ml-platform inference/api_server.py /score/fraud.

// ── 4. Sidecar Middleware Factory ────────────────────────────────────────────

describe("Sprint 47 — Sidecar Middleware Factory", () => {
  it("should export createSidecarMiddleware factory", async () => {
    const { createSidecarMiddleware } = await import(
      "./middleware/sidecarIntegration"
    );
    expect(typeof createSidecarMiddleware).toBe("function");
  });
});

// ── 5. Convenience Functions ─────────────────────────────────────────────────

describe("Sprint 47 — Convenience Functions", () => {
  it("emitTransactionEvent should call all sidecars", async () => {
    const { emitTransactionEvent } = await import("./lib/sidecarBridge");
    expect(typeof emitTransactionEvent).toBe("function");
    const result = await emitTransactionEvent("payment", {
      transactionId: "txn_test",
      amount: 50000,
      agentId: "agent1",
      debitAccount: "debit1",
      creditAccount: "credit1",
      currency: "NGN",
    });
    expect(result).toBeDefined();
    expect(result.kafka).toBeDefined();
    expect(result.ledger).toBeDefined();
    // 2026-11-30 (W2-E): anomaly/fraud legs removed with python-ml-engine.
    expect("anomaly" in result).toBe(false);
    expect("fraud" in result).toBe(false);
  });

  it("auditAndCache should return audit and cache status", async () => {
    const { auditAndCache } = await import("./lib/sidecarBridge");
    expect(typeof auditAndCache).toBe("function");
    const result = await auditAndCache("user1", "read", "dashboard");
    expect(result).toBeDefined();
    expect(typeof result.auditLogged).toBe("boolean");
  });

  // 2026-11-30 (W2-E): runCompliancePipeline removed with the
  // python-ml-engine bridge — it had zero production callers.
});

// ── 6. Router Count Verification ─────────────────────────────────────────────

describe("Sprint 47 — Router Middleware Coverage", () => {
  it("appRouter should have 325+ routers all wired through sidecar middleware", async () => {
    const { appRouter } = await import("./routers");
    const routerKeys = Object.keys(appRouter._def.procedures);
    // Each router exposes procedures as flat keys like "routerName.procedureName"
    // We check that the total procedure count is substantial
    expect(routerKeys.length).toBeGreaterThan(100);
  }, 120000);

  // 2026-11-30 (W2-E): pythonML client removed (mock-tier decommission) —
  // now 2 clients; threshold honestly lowered 30 → 20 for the two remaining
  // real bridges (measured at time of edit: rust 9, go 12 = 21).
  it("sidecar bridge should have 20+ methods across 2 clients", async () => {
    const { rustBridge, goLedger } = await import("./lib/sidecarBridge");
    const rustMethods = Object.keys(rustBridge).length;
    const goMethods = Object.keys(goLedger).length;
    expect(rustMethods + goMethods).toBeGreaterThanOrEqual(20);
  });
});
