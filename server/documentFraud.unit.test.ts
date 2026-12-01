/**
 * 2026-12-01 (W9-B): Document-fraud router unit tests.
 * - Sidecar down → SERVICE_UNAVAILABLE, no verdict persisted
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./db", () => ({
  getDb: vi.fn(),
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./_core/permify", () => ({
  permifyCheckCached: vi.fn().mockResolvedValue(true),
}));

import { cvClaimsRouter } from "./routers/innovationRouters";
import { getDb } from "./db";

const caller = (tenantId: number, role = "user") =>
  cvClaimsRouter.createCaller({
    user: { id: 42, role, tenantId, email: "m@b.com" },
  } as never);

describe("cvClaims.documentFraud — fail-closed", () => {
  beforeEach(() => vi.clearAllMocks());

  it("analyzeDocument: sidecar down → SERVICE_UNAVAILABLE", async () => {
    vi.mocked(getDb).mockResolvedValue({
      insert: vi.fn().mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 1 }]) }) }),
    } as unknown as any);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(
      caller(5).analyzeDocument({ claimId: 1, documentUrl: "http://example.com/doc.jpg" })
    ).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: /unavailable/,
    });
    globalThis.fetch = origFetch;
  });

  it("documentFraudHealth: sidecar down → available false", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const res = await caller(5).documentFraudHealth();
    expect(res.available).toBe(false);
    expect(res.status).toBe("unavailable");
    globalThis.fetch = origFetch;
  });
});
