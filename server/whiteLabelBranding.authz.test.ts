/**
 * 2026-12-01 (W8-C fix1, T-W8A-BRANDING sweep): whiteLabelBranding router
 * authz. Procedures:
 *   getStats      → adminProcedure (aggregate counts = ops-internal)
 *   listBrands    → adminProcedure (all-tenant enumeration = ops-internal)
 *   getBranding   → protectedProcedure (public-per-tenant: login-page data)
 *   updateBranding→ protectedProcedure + caller-tenant scoping
 *                    (write target = ctx.user.tenantId; mismatch → FORBIDDEN)
 * Harness: direct router import; permify + db stubbed at module boundary.
 * The adminProcedure middleware chain runs unmodified; the tenant-scoping
 * logic lives in the handler and is exercised here.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { whiteLabelBrandingRouter } from "./routers/whiteLabelBranding";

vi.mock("./_core/permify", () => ({
  permifyCheckCached: vi.fn().mockResolvedValue(true),
}));

// getDb() → null: queries return honest zero shapes; mutations reach the
// handler but throw "DB not available" (INTERNAL_SERVER_ERROR). For authz
// testing, the important distinction is FORBIDDEN vs. handler-reached.
vi.mock("./db", () => ({
  getDb: vi.fn().mockResolvedValue(null),
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));

const caller = (
  user: null | { id: number; role: string; tenantId?: number | null }
) => whiteLabelBrandingRouter.createCaller({ user } as never);

describe("T-W8A-BRANDING sweep: whiteLabelBranding authz", () => {
  beforeEach(() => vi.clearAllMocks());

  // ── getStats (adminProcedure) ──
  it("getStats: unauthenticated → UNAUTHORIZED", async () => {
    await expect(caller(null).getStats()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("getStats: member role → FORBIDDEN", async () => {
    await expect(
      caller({ id: 42, role: "user" }).getStats()
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("getStats: admin + Permify allow → handler runs (honest zero shape)", async () => {
    const res = await caller({ id: 1, role: "admin" }).getStats();
    expect(res).toMatchObject({
      totalBrands: 0,
      activeBrands: 0,
      customDomains: 0,
    });
  });

  // ── listBrands (adminProcedure) ──
  it("listBrands: member → FORBIDDEN", async () => {
    await expect(
      caller({ id: 42, role: "user" }).listBrands()
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("listBrands: admin → handler runs (empty shape)", async () => {
    const res = await caller({ id: 1, role: "admin" }).listBrands();
    expect(res).toMatchObject({ brands: [], total: 0 });
  });

  // ── getBranding (protectedProcedure, public-per-tenant) ──
  it("getBranding: unauthenticated → UNAUTHORIZED", async () => {
    await expect(
      caller(null).getBranding({ tenantId: 1 })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("getBranding: member can read any tenant (public-per-tenant)", async () => {
    // Branding is login-page data — not sensitive. Member read is allowed.
    // DB is null in the sandbox → handler reached but throws ISE.
    // We assert NOT FORBIDDEN to prove the protectedProcedure let it through.
    await expect(
      caller({ id: 42, role: "user" }).getBranding({ tenantId: 99 })
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  // ── updateBranding (protectedProcedure + caller-tenant scoping) ──
  it("updateBranding: unauthenticated → UNAUTHORIZED", async () => {
    await expect(
      caller(null).updateBranding({
        tenantId: 1,
        appName: "Evil",
      })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("updateBranding: no tenant affiliation → FORBIDDEN", async () => {
    await expect(
      caller({ id: 42, role: "user" }).updateBranding({
        tenantId: 1,
        appName: "Evil",
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("updateBranding: foreign-tenant write → FORBIDDEN", async () => {
    // Caller is in tenant 5; tries to write tenant 7.
    await expect(
      caller({ id: 42, role: "user", tenantId: 5 }).updateBranding({
        tenantId: 7,
        appName: "Evil",
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("updateBranding: own-tenant write reaches handler (DB null → ISE)", async () => {
    // Caller is in tenant 5; writes tenant 5. Auth passes; handler reached.
    // DB is null in the sandbox → "DB not available" → INTERNAL_SERVER_ERROR.
    // We assert NOT FORBIDDEN to prove the tenant scoping let it through.
    await expect(
      caller({ id: 42, role: "user", tenantId: 5 }).updateBranding({
        tenantId: 5,
        appName: "Good",
      })
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
});
