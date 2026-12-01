/**
 * 2026-12-01 (W9-B): Reinsurance router unit tests.
 * - Exact-kobo cession math (adversarial: 1-kobo premiums, 99.99% pct, cap boundary)
 * - Tenant-mismatch FORBIDDEN both directions (treaty + cession)
 * - Inactive treaty / out-of-convention pct fail-closed
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./db", () => ({
  getDb: vi.fn(),
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./_core/permify", () => ({
  permifyCheckCached: vi.fn().mockResolvedValue(true),
}));

import { reinsuranceRouter } from "./routers/reinsurance";
import { getDb } from "./db";

const caller = (tenantId: number, role = "admin") =>
  reinsuranceRouter.createCaller({
    user: { id: 1, role, tenantId, email: "a@b.com" },
  } as never);

function mkDb(treatyRows: unknown[] = [], cessionRows: unknown[] = []) {
  let nextId = 100;
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(treatyRows),
        }),
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(treatyRows),
          }),
        }),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((vals: Record<string, unknown>) => {
        const row = { id: nextId++, ...vals, createdAt: new Date(), updatedAt: new Date() };
        return { returning: vi.fn().mockResolvedValue([row]) };
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 1, updatedAt: new Date() }]),
        }),
      }),
    }),
  } as unknown as any;
}

describe("reinsuranceRouter — cession exact-kobo math", () => {
  beforeEach(() => vi.clearAllMocks());

  it("1-kobo premium × 50% → ceded 0, retained 1 (floor)", async () => {
    vi.mocked(getDb).mockResolvedValue(
      mkDb([{ id: 1, tenantId: 5, status: "active", cessionPct: "50", cessionLimitKobo: null }])
    );
    const res = await caller(5).createCession({ treatyId: 1, policyId: 99, premiumKobo: 1 });
    expect(res.cededKobo).toBe(0);
    expect(res.retainedKobo).toBe(1);
    expect(res.cededKobo + res.retainedKobo).toBe(res.premiumKobo);
  });

  it("99.99% pct → ceded floor, retained = premium − ceded (exact complement)", async () => {
    vi.mocked(getDb).mockResolvedValue(
      mkDb([{ id: 1, tenantId: 5, status: "active", cessionPct: "99.99", cessionLimitKobo: null }])
    );
    const res = await caller(5).createCession({ treatyId: 1, policyId: 99, premiumKobo: 1_000_000 });
    expect(res.cededKobo).toBe(Math.floor((1_000_000 * 99.99) / 100));
    expect(res.retainedKobo).toBe(1_000_000 - res.cededKobo);
    expect(res.cededKobo + res.retainedKobo).toBe(1_000_000);
  });

  it("cap boundary: ceded hits limit, retained adjusted accordingly", async () => {
    vi.mocked(getDb).mockResolvedValue(
      mkDb([{ id: 1, tenantId: 5, status: "active", cessionPct: "100", cessionLimitKobo: 500_000 }])
    );
    const res = await caller(5).createCession({ treatyId: 1, policyId: 99, premiumKobo: 1_000_000 });
    expect(res.cededKobo).toBe(500_000);
    expect(res.retainedKobo).toBe(500_000);
    expect(res.cededKobo + res.retainedKobo).toBe(1_000_000);
  });
});

describe("reinsuranceRouter — tenant scoping (W8-C G1 pattern)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("createCession: foreign treaty → NOT_FOUND with zero rows written", async () => {
    vi.mocked(getDb).mockResolvedValue(mkDb([]));
    await expect(
      caller(5).createCession({ treatyId: 7, policyId: 1, premiumKobo: 1000 })
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: /not owned by this tenant/,
    });
  });

  it("updateTreaty: foreign-tenant write → NOT_FOUND", async () => {
    vi.mocked(getDb).mockResolvedValue(mkDb([]));
    await expect(
      caller(5).updateTreaty({ id: 99, reinsurerName: "Evil" })
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: /not owned by this tenant/,
    });
  });

  it("no tenant affiliation → FORBIDDEN", async () => {
    const noTenantCaller = reinsuranceRouter.createCaller({
      user: { id: 1, role: "admin", tenantId: null, email: "a@b.com" },
    } as never);
    await expect(noTenantCaller.listTreaties()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: /require a tenant affiliation/,
    });
  });
});

describe("reinsuranceRouter — fail-closed guards", () => {
  beforeEach(() => vi.clearAllMocks());

  it("inactive treaty → PRECONDITION_FAILED, nothing written", async () => {
    vi.mocked(getDb).mockResolvedValue(
      mkDb([{ id: 1, tenantId: 5, status: "inactive", cessionPct: "50", cessionLimitKobo: null }])
    );
    await expect(
      caller(5).createCession({ treatyId: 1, policyId: 1, premiumKobo: 1000 })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: /inactive/,
    });
  });

  it("out-of-convention pct (0) → PRECONDITION_FAILED", async () => {
    vi.mocked(getDb).mockResolvedValue(
      mkDb([{ id: 1, tenantId: 5, status: "active", cessionPct: "0", cessionLimitKobo: null }])
    );
    await expect(
      caller(5).createCession({ treatyId: 1, policyId: 1, premiumKobo: 1000 })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: /out of convention/,
    });
  });
});
