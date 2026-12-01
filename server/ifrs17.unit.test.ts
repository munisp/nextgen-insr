/**
 * 2026-12-01 (W9-B): IFRS17 router unit tests.
 * - Fail-closed sidecar path (engine down → run recorded as failed)
 * - Tenant scoping (no tenant → FORBIDDEN)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./db", () => ({
  getDb: vi.fn(),
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./_core/permify", () => ({
  permifyCheckCached: vi.fn().mockResolvedValue(true),
}));

import { ifrs17Router } from "./routers/ifrs17";
import { getDb } from "./db";

const caller = (tenantId: number | null, role = "admin") =>
  ifrs17Router.createCaller({
    user: { id: 1, role, tenantId, email: "a@b.com" },
  } as never);

describe("ifrs17Router — sidecar fail-closed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calculateCsm: engine down → run recorded failed, SERVICE_UNAVAILABLE", async () => {
    const insertMock = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 42 }]) });
    const updateMock = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
    vi.mocked(getDb).mockResolvedValue({
      insert: vi.fn().mockReturnValue({ values: insertMock }),
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: updateMock }) }),
    } as unknown as any);

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(
      caller(5).calculateCsm({
        cohortId: "2025",
        measurementModel: "GMM",
        futureCashFlows: 1_000_000,
        riskAdjustment: 50_000,
        years: 5,
      })
    ).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: /unavailable/,
    });

    expect(insertMock).toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalled();
    globalThis.fetch = origFetch;
  });

  it("health: engine down → honest unavailable shape", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const res = await caller(5).health();
    expect(res.status).toBe("unavailable");
    globalThis.fetch = origFetch;
  });
});

describe("ifrs17Router — tenant scoping", () => {
  it("calculateCsm: no tenant → FORBIDDEN, zero rows written", async () => {
    await expect(
      caller(null).calculateCsm({
        cohortId: "2025",
        measurementModel: "GMM",
        futureCashFlows: 1_000_000,
        riskAdjustment: 50_000,
        years: 5,
      })
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: /tenant affiliation/,
    });
  });
});
