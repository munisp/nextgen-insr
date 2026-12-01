/**
 * 2026-12-01 (W8-A, T-W7A-3): whiteLabelOnboarding.getStats /
 * listApplications authz — protectedProcedure → adminProcedure.
 *
 * Contract under test (the bug was member-readable white-label tenant data):
 *   - unauthenticated              → UNAUTHORIZED
 *   - role 'user'                  → FORBIDDEN (this access WAS the bug)
 *   - admin + Permify allows       → handler runs (read-only responses)
 *
 * Harness: direct router import; permify + db stubbed at the module
 * boundary — the adminProcedure middleware chain runs unmodified.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { whiteLabelOnboardingRouter } from "./routers/whiteLabelOnboarding";

vi.mock("./_core/permify", () => ({
  permifyCheckCached: vi.fn().mockResolvedValue(true),
}));

// getDb() → null exercises the handlers' honest empty responses (no DB in
// unit sandbox); the authz decisions happen BEFORE any db access.
vi.mock("./db", () => ({
  getDb: vi.fn().mockResolvedValue(null),
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));

function makeCtx(user: null | { id: number; role: string }) {
  return { user } as never;
}

const caller = (user: null | { id: number; role: string }) =>
  whiteLabelOnboardingRouter.createCaller(makeCtx(user));

describe("T-W7A-3: whiteLabelOnboarding read procs are admin-gated", () => {
  beforeEach(() => vi.clearAllMocks());

  it("getStats: unauthenticated → UNAUTHORIZED", async () => {
    await expect(caller(null).getStats()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("getStats: member role → FORBIDDEN (member access was the bug)", async () => {
    await expect(
      caller({ id: 42, role: "user" }).getStats()
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("listApplications: member role → FORBIDDEN", async () => {
    await expect(
      caller({ id: 42, role: "user" }).listApplications({ limit: 5 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("getStats: admin + Permify allow → handler runs (honest empty shape)", async () => {
    const res = await caller({ id: 1, role: "admin" }).getStats();
    expect(res).toMatchObject({
      totalApplications: 0,
      pending: 0,
      approved: 0,
      rejected: 0,
    });
  });

  it("listApplications: admin + Permify allow → handler runs", async () => {
    const res = await caller({ id: 1, role: "admin" }).listApplications({
      limit: 5,
    });
    expect(res).toMatchObject({ applications: [], total: 0 });
  });
});
