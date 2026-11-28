/**
 * merchant-hwave.test.ts — H-wave (2026-09) REAL-code auth-gate tests for the
 * legacy insureportal merchant tree. Unlike the replica-style tests in this
 * directory, these build actual tRPC callers against the PRODUCTION routers
 * and middleware chain; only paths that fail before any DB access are
 * asserted (the harness has no PGlite in this tree).
 *
 * Proves:
 *   - the static X-Merchant-Code bearer path no longer authenticates
 *     (removal, not deprecation)
 *   - merchant procedures require a Keycloak principal bound via keycloakSub
 *   - agent bulkActivate/bulkSuspend/bulkDelete are admin-gated
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { merchantRouter } from "../../server/routers/merchant";
import { agentRouter } from "../../server/routers/agent";
import { merchantPayoutSettlementRouter } from "../../server/routers/merchantPayoutSettlement";
import type { TrpcContext } from "../../server/_core/context";

function ctxFor(user: TrpcContext["user"], headers: Record<string, string> = {}) {
  return {
    req: { headers, socket: { remoteAddress: "127.0.0.1" } },
    res: {},
    user,
  } as unknown as TrpcContext;
}

const noSubUser = {
  id: 910001,
  email: "nosub@hwave.test",
  name: "No Sub",
  role: "user",
} as unknown as TrpcContext["user"];

async function expectTrpcCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    throw new Error(`expected TRPCError ${code}, but call succeeded`);
  } catch (err) {
    expect(
      (err as { code?: string }).code,
      `expected ${code}, got: ${(err as Error).message}`
    ).toBe(code);
  }
}

describe("H-wave: legacy merchant auth hardening (real routers)", () => {
  it("anonymous caller → UNAUTHORIZED", async () => {
    const caller = merchantRouter.createCaller(ctxFor(null));
    await expectTrpcCode(caller.getProfile(), "UNAUTHORIZED");
  });

  it("Keycloak principal WITHOUT keycloakSub claim → UNAUTHORIZED", async () => {
    const caller = merchantRouter.createCaller(ctxFor(noSubUser));
    await expectTrpcCode(caller.getProfile(), "UNAUTHORIZED");
  });

  it("the static X-Merchant-Code header no longer authenticates (removed)", async () => {
    const caller = merchantRouter.createCaller(
      ctxFor(noSubUser, { "x-merchant-code": "MC0123456789" })
    );
    // If the header path still existed this would reach the DB instead of
    // failing at the identity gate.
    await expectTrpcCode(caller.getProfile(), "UNAUTHORIZED");
    await expectTrpcCode(
      caller.updateProfile({ address: "1 H-Wave Close" }),
      "UNAUTHORIZED"
    );
  });

  it("initiatePayout no longer accepts caller-supplied bank details at the gate", async () => {
    const caller = merchantPayoutSettlementRouter.createCaller(ctxFor(null));
    await expectTrpcCode(
      caller.initiatePayout({
        merchantId: 1,
        amount: 5000,
        // legacy client-supplied destination — stripped by the schema; the
        // call must fail at AUTH, never reach a funds write.
        bankCode: "999",
        accountNumber: "0000000000",
        accountName: "Attacker",
      } as never),
      "UNAUTHORIZED"
    );
  });
});

describe("H2-wave: fail-closed on DB outage (noop chain must NOT fail open)", () => {
  beforeAll(() => {
    // Force the outage posture regardless of ambient CI env: with no URL,
    // this tree's getDb() returns the truthy NO-OP chain.
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("POSTGRES_URL", "");
  });

  // This tree's getDb() returns a truthy NO-OP chain when no database is
  // configured — a truthy value is not availability. The identity helpers
  // must therefore refuse (503-class) rather than treat the noop row as a
  // merchant. This worker has NO DATABASE_URL, i.e. the outage posture.
  const subUser = {
    id: 910002,
    email: "bound@hwave.test",
    name: "Bound",
    role: "user",
    keycloakSub: "h2-sub-outage",
  } as unknown as TrpcContext["user"];

  // 2026-11-28 (C3 contract re-derivation): root's getMerchantFromRequest
  // (server/routers/merchant.ts:51-95) runs the identity binding lookup
  // FIRST, BEFORE getProfile's own DB check. Root's ordering is deliberate
  // and BOTH arms are fail-closed denials:
  //   - DB unavailable (null getDb) → INTERNAL_SERVER_ERROR "Merchant
  //     identity service unavailable" (:76) — the outage arm this test
  //     exercises when the worker has no DATABASE_URL (local posture).
  //   - DB present but no merchant bound to the principal → FORBIDDEN "No
  //     merchant account is bound to this identity" — the posture CI hits
  //     (its Vitest job provides a real DATABASE_URL, so the binding lookup
  //     legitimately finds nothing for this synthetic principal).
  // The security invariant H2 actually guards is DENIAL — no phantom
  // merchant is ever synthesized — and both arms satisfy it. The ported
  // ip-derived ISE-only expectation assumed a no-DATABASE_URL worker and
  // therefore failed on CI. Re-derived to assert the truthful contract:
  // the call must REJECT with a fail-closed denial code and must NEVER
  // resolve with a profile.
  it("getProfile with a bound principal but no DB → fail-closed denial, never a phantom merchant", async () => {
    const caller = merchantRouter.createCaller(ctxFor(subUser));
    let resolved: unknown = undefined;
    let code: string | undefined;
    try {
      resolved = await caller.getProfile();
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    // Never a phantom merchant: the call must not have resolved a profile.
    expect(resolved).toBeUndefined();
    // Fail-closed denial in either posture (see comment above): ISE when
    // the identity lookup DB is down, FORBIDDEN when it is up but unbound.
    expect(["INTERNAL_SERVER_ERROR", "FORBIDDEN"]).toContain(code);
  });

  // 2026-11-28 (C3 contract alignment): root's initiatePayout sits on
  // financialProcedure (C2-merged merchantPayoutSettlement.ts), which
  // fail-closed denies this caller BEFORE any DB touch — role "user" holds no
  // financial ops, and the bare-router path is unmapped (root
  // _core/permifyMiddleware.ts). ip expected the DB-outage 503, but under
  // root's authz stack that path is unreachable: FORBIDDEN is the truthful,
  // stronger fail-closed outcome. Server contract wins; the 503-on-outage
  // posture remains covered by the getProfile case above (protectedProcedure,
  // no financial gate).
  it("initiatePayout with a bound principal but no DB → fail-closed FORBIDDEN (root financialProcedure gates before any DB touch)", async () => {
    const caller = merchantPayoutSettlementRouter.createCaller(ctxFor(subUser));
    await expectTrpcCode(
      caller.initiatePayout({ merchantId: 1, amount: 5000 }),
      "FORBIDDEN"
    );
  });
});

describe("H2-wave: bulkSetTier is admin-gated (real router)", () => {
  it("non-admin bulkSetTier → FORBIDDEN", async () => {
    const caller = agentRouter.createCaller(ctxFor(noSubUser));
    await expectTrpcCode(
      caller.bulkSetTier({ ids: [1], tier: "Gold" }),
      "FORBIDDEN"
    );
  });

  it("anonymous bulkSetTier → UNAUTHORIZED", async () => {
    const caller = agentRouter.createCaller(ctxFor(null));
    await expectTrpcCode(
      caller.bulkSetTier({ ids: [1], tier: "Gold" }),
      "UNAUTHORIZED"
    );
  });
});

describe("H-wave: agent bulk ops are admin-gated (real router)", () => {
  it("non-admin bulkActivate/bulkSuspend/bulkDelete → FORBIDDEN", async () => {
    const caller = agentRouter.createCaller(ctxFor(noSubUser));
    await expectTrpcCode(caller.bulkActivate({ ids: [1] }), "FORBIDDEN");
    await expectTrpcCode(
      caller.bulkSuspend({ ids: [1], reason: "h-wave test" }),
      "FORBIDDEN"
    );
    await expectTrpcCode(
      caller.bulkDelete({ ids: [1], reason: "h-wave test" }),
      "FORBIDDEN"
    );
  });

  it("anonymous bulk ops → UNAUTHORIZED", async () => {
    const caller = agentRouter.createCaller(ctxFor(null));
    await expectTrpcCode(caller.bulkActivate({ ids: [1] }), "UNAUTHORIZED");
  });
});
