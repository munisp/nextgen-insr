/**
 * memberAutopayW13.test.ts — W13 (2026-12-02)
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";

process.env.PERMIFY_FAIL_OPEN = "true";
process.env.TB_REGISTRY_FORCE = "0";

const ORIGINAL_TB_URL = process.env.TB_SIDECAR_URL;
beforeAll(() => { process.env.TB_SIDECAR_URL = "http://127.0.0.1:1"; });
afterAll(() => { process.env.TB_SIDECAR_URL = ORIGINAL_TB_URL; });

describe("W13 autopay middleware-complete", () => {
  it("autopayTbRef is deterministic for same premium+dueDate", async () => {
    const { autopayTbRef } = await import("../../server/lib/autopayEngine");
    const d1 = new Date("2026-12-02T00:00:00.000Z");
    expect(autopayTbRef(42, d1)).toBe("AUTOPAY-42-2026-12-02");
    expect(autopayTbRef(42, d1)).toBe(autopayTbRef(42, new Date("2026-12-02T23:59:59.000Z")));
    expect(autopayTbRef(42, d1)).not.toBe(autopayTbRef(43, d1));
  });

  it("TB unavailable leads to deferred, not failed", async () => {
    const { tbCreateTransfer, TBLedgerUnavailableError } = await import("../../server/tbClient");
    try {
      await tbCreateTransfer({ debitAccountId: "customer-premium-1", creditAccountId: "premium-pool", amount: 50000, ledger: 1000, code: 100, ref: "AUTOPAY-TEST-1-2026-12-02", txType: "autopay_premium" });
      expect.fail("Should have thrown");
    } catch (e) { expect(e).toBeInstanceOf(TBLedgerUnavailableError); }
  });

  it("temporal signal returns null when unreachable", async () => {
    const { signalAutopayMandateCreated } = await import("../../server/temporal");
    const result = await signalAutopayMandateCreated({ mandateId: 999999, policyId: 999999, customerId: 1, paystackAuthorizationCode: "test_auth", email: "test@example.com" });
    expect(result).toBeNull();
  });

  it("temporal collection workflow start returns null when unreachable (R1)", async () => {
    const { startAutopayCollectionWorkflow } = await import("../../server/temporal");
    const result = await startAutopayCollectionWorkflow();
    expect(result).toBeNull();
  });
});
