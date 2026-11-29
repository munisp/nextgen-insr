/**
 * mlScoringFraudAssessments.test.ts — T-W2C-5 (2026-11-30, W2-D).
 *
 * FAIL-LOUD PIN TEST for the fraud_assessments write path added in W2-C
 * (server/routers/mlScoringService.ts scoreClaim / batchScore →
 * drizzle/0098_fraud_assessments.sql). Verifier S2 note: no test exercised
 * the insert-FAILURE path — the insert must PROPAGATE (the mutation
 * rejects), never be swallowed into a success response, or the ML training
 * ledger would silently lose rows while the API reports scores.
 *
 * Failure injection (documented, deliberate — this is a failure-path pin
 * test, not a production-path fake): the db double's `insert()` succeeds
 * for ml_score_results and REJECTS for fraud_assessments; the claim-risk
 * scorer module is stubbed with real-shaped outputs so the test isolates
 * the insert semantics. The mutation handler under test is the REAL code.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// The mock factory runs during import evaluation (before this module's
// body), so the shared log must be lazily created on globalThis.
function getLog(): string[] {
  const g = globalThis as Record<string, unknown>;
  if (!Array.isArray(g.__w2dInsertLog)) g.__w2dInsertLog = [];
  return g.__w2dInsertLog as string[];
}
const insertLog: string[] = getLog();

vi.mock("./lib/claimRiskScorer", () => ({
  MODEL_TYPE: "heuristic-v1",
  loadClaimRiskWeights: vi.fn(async () => ({ weights: {}, bias: 0 })),
  computeClaimRiskScore: vi.fn(() => ({
    score: 0.61,
    riskBand: "medium",
    featureBreakdown: { features: { amountToPremiumRatio: { raw: 8.8 } } },
  })),
}));

// Universal thenable chainable for select(...).from(...).where(...)... —
// any method chain is legal; awaiting yields the supplied rows.
function makeSelectChain(rows: unknown[]): unknown {
  const target = { then: (res: (v: unknown) => unknown) => res(rows) };
  return new Proxy(target, {
    get: (t, k) =>
      k === "then" ? t.then : (..._args: unknown[]) => makeSelectChain(rows),
  });
}

// Real-shaped rows for the router's OWN extractClaimFeatures selects
// (claims / policies / count history — mlScoringService.ts lines 33-80).
const CLAIM_ROW = {
  id: 42, policyId: 7, claimantId: 100, claimNumber: "CLM-42",
  claimedAmount: "500000.00", approvedAmount: null, isFraudSuspected: false,
  incidentType: "motor", status: "submitted",
  incidentDate: new Date("2026-01-01"), reportedDate: new Date("2026-01-05"),
};
const POLICY_ROW = {
  id: 7, customerId: 100, policyNumber: "POL-7", policyType: "motor",
  annualPremium: "120000.00", status: "active",
  startDate: new Date("2025-06-01"), endDate: new Date("2026-06-01"),
};

// vi.mock factories are hoisted — the double is built INSIDE the factory
// (dynamic imports only) and exposed via globalThis for assertions.
vi.mock("./db", async () => {
  const { policies: policiesTable } = await import("../drizzle/schema");
  const log = getLog();
  const db = {
    select: vi.fn((cols?: unknown) => ({
      from: vi.fn((table: unknown) =>
        cols
          ? makeSelectChain([{ total: 2 }])
          : table === policiesTable
            ? makeSelectChain([POLICY_ROW])
            : makeSelectChain([CLAIM_ROW])
      ),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        const isFraudAssessments =
          !!values && typeof values === "object" && "modelVersion" in values;
        log.push(isFraudAssessments ? "fraud_assessments" : "other");
        if (isFraudAssessments) {
          // Directly awaited by scoreClaim — a rejecting thenable.
          return Promise.reject(
            new Error('insert into "fraud_assessments" violates deadlock (injected)')
          );
        }
        return {
          returning: vi.fn(async () => [{ id: 123 }]),
          onConflictDoUpdate: vi.fn(async () => []),
          onConflictDoNothing: vi.fn(async () => []),
        };
      }),
    })),
  };
  return { getDb: vi.fn(async () => db) };
});

import { appRouter } from "./routers";

function makeCtx() {
  return {
    user: { id: 1, email: "actuary@insuretech.ng", role: "admin", name: "A" },
    req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } },
    res: { cookie: () => undefined, clearCookie: () => undefined },
  } as never;
}

describe("fraud_assessments insert failure propagation (T-W2C-5)", () => {
  beforeEach(() => insertLog.splice(0));

  it("scoreClaim REJECTS when the fraud_assessments insert fails (no swallow)", async () => {
    const caller = appRouter.createCaller(makeCtx());
    await expect(caller.mlScoring.scoreClaim({ claimId: 42 })).rejects.toThrow(
      /fraud_assessments/
    );
    // Both inserts were attempted — the failure was not avoided by
    // skipping the ledger write.
    expect(insertLog).toContain("fraud_assessments");
  });

  it("batchScore REJECTS when the fraud_assessments insert fails", async () => {
    const caller = appRouter.createCaller(makeCtx());
    await expect(
      caller.mlScoring.batchScore({ claimIds: [42] })
    ).rejects.toThrow(/fraud_assessments/);
    expect(insertLog).toContain("fraud_assessments");
  });
});
