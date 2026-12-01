/**
 * KYC Router Tests
 * Tests for startLiveness, submitLivenessFrame, verifyDocument, getStatus, listSessions
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { appRouter } from "./routers.js";
import type { TrpcContext } from "./_core/context.js";

// ─── Mock DB ─────────────────────────────────────────────────────────────────
// vi.hoisted runs before vi.mock hoisting, so kycRow is available in the factory
const { kycRow } = vi.hoisted(() => ({
  kycRow: () => ({
    id: 1,
    agentId: 1,
    status: "liveness_passed",
    livenessPassed: true,
    livenessScore: "0.97",
    // 2026-12-01 (W7-B apply): server-issued challenge binding fields —
    // submitLivenessFrame now requires input.challengeId to match the
    // session's stored livenessChallenge.
    livenessChallenge: "ch_test_001",
    livenessMethod: "head_turn",
    docType: "NIN",
    docExtractedName: "Emeka Eze",
    docExtractedDob: "1990-01-01",
    docExtractedIdNumber: "12345678901",
    docConfidence: "0.92",
    docFraudIndicators: [],
    complianceRecordId: "case_001",
    serviceAvailable: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  }),
}));
vi.mock("./db.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./db.js")>();
  return {
    ...actual,
    getDb: vi.fn().mockResolvedValue({
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: 1,
              agentId: 1,
              status: "pending",
              livenessResult: null,
              livenessScore: null,
              ocrResult: null,
              ocrConfidence: null,
              extractedName: null,
              extractedDob: null,
              extractedIdNumber: null,
              fraudIndicators: null,
              serviceAvailable: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]),
        }),
      }),
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([kycRow()]),
            }),
            limit: vi.fn().mockResolvedValue([kycRow()]),
          }),
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              offset: vi.fn().mockResolvedValue([kycRow()]),
            }),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: 1,
                status: "liveness_passed",
                livenessResult: "passed",
                livenessScore: 0.97,
              },
            ]),
          }),
        }),
      }),
    }),
  };
});

// ─── Mock kycClient ───────────────────────────────────────────────────────────
// 2026-12-01 (W7-B apply): engine multi-frame challenge adapters mocked.
// startEngineLivenessChallenge returns null here so startLiveness exercises
// the documented legacy-fallback path (engine unreachable → legacy challenge;
// see the HONEST FALLBACK NOTE in routers/kyc.ts); submitLivenessFrame uses
// the engine adapter mocks below. verifyLivenessChallenge was removed with
// the single-frame path.
// 2026-12-01 (W7-C, T-W7B-OBS1): hoisted so tests can override per-case.
const mockEngineComplete = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    passed: true,
    challengeType: "head_turn",
    raw: { passed: true, yaw_range: 60 },
  })
);

vi.mock("./_core/kycClient.js", () => ({
  createLivenessChallenge: vi.fn().mockResolvedValue({
    challengeId: "ch_test_001",
    instruction: "Please blink twice",
    method: "active_blink",
    expiresIn: 60,
    serviceAvailable: true,
  }),
  startEngineLivenessChallenge: vi.fn().mockResolvedValue(null),
  enginePassiveLiveness: vi
    .fn()
    // 3 frames: face bbox center-x moves −30 → 0 → +30 px (real head-turn
    // evidence; engine evaluator requires a >10 range)
    .mockResolvedValueOnce({
      isReal: true,
      antiSpoofScore: 0.97,
      facialArea: { x: 100, y: 40, w: 80, h: 80 },
    })
    .mockResolvedValueOnce({
      isReal: true,
      antiSpoofScore: 0.97,
      facialArea: { x: 130, y: 40, w: 80, h: 80 },
    })
    .mockResolvedValue({
      isReal: true,
      antiSpoofScore: 0.97,
      facialArea: { x: 160, y: 40, w: 80, h: 80 },
    }),
  engineFaceEmotion: vi.fn().mockResolvedValue("neutral"),
  submitEngineChallengeFrame: vi.fn().mockResolvedValue(true),
  // 2026-12-01 (W7-C, T-W7B-OBS1): the real engine now ECHOES challenge_type
  // in /challenge/complete; the mock echoes "head_turn" (the type derived
  // from the seeded session's stored method) so the new compare passes on
  // the happy path. The mismatch test below overrides with mockEngineComplete.
  completeEngineLivenessChallenge: (...args: unknown[]) =>
    mockEngineComplete(...args),
  processDocument: vi.fn().mockResolvedValue({
    passed: true,
    confidence: 0.92,
    extractedName: "Emeka Eze",
    extractedDob: "1990-01-01",
    extractedIdNumber: "12345678901",
    documentType: "nin_slip",
    fraudIndicators: [],
    serviceAvailable: true,
  }),
  storeComplianceRecord: vi.fn().mockResolvedValue({
    caseId: "case_001",
    status: "approved",
    serviceAvailable: true,
  }),
}));

// ─── Mock agent auth ──────────────────────────────────────────────────────────
vi.mock("./middleware/agentAuth.js", () => ({
  getAgentFromCookie: vi.fn().mockResolvedValue({
    id: 1,
    agentId: "AGT001",
    name: "Test Agent",
    role: "agent",
    tier: "Silver",
    premiumReserve: 100000,
    commissionBalance: 5000,
    loyaltyPoints: 250,
  }),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────
function makeCaller(role: "agent" | "admin" = "agent") {
  const ctx: TrpcContext = {
    req: { cookies: { agent_session: "mock_token" } } as any,
    res: {} as any,
    user:
      role === "admin"
        ? ({
            id: 1,
            name: "Admin",
            role: "admin",
            keycloakSub: "admin-sub",
          } as any)
        : ({
            id: 2,
            name: "Test Agent",
            role: "user",
            agentId: "AGT001",
            username: "test-agent",
            email: "agent@insureportal.io",
          } as any),
  };
  return appRouter.createCaller(ctx);
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe("kyc.startLiveness", () => {
  it("creates a KYC session and returns a liveness challenge", async () => {
    const caller = makeCaller();
    const result = await caller.kyc.startLiveness({ method: "active_blink" });
    expect(result).toHaveProperty("sessionId");
    expect(result).toHaveProperty("challengeId");
    expect(result.instruction).toBe("Please blink twice");
    expect(result.serviceAvailable).toBe(true);
  });

  it("handles KYC service unavailability gracefully", async () => {
    // The procedure always returns a session; serviceAvailable reflects upstream state
    const caller = makeCaller();
    const result = await caller.kyc.startLiveness({ method: "passive" });
    // Should always return a sessionId regardless of service state
    expect(result).toHaveProperty("sessionId");
    expect(result).toHaveProperty("serviceAvailable");
  });
});

describe("kyc.submitLivenessFrame", () => {
  it("verifies multi-frame liveness evidence and marks session as liveness_passed", async () => {
    const caller = makeCaller();
    // 2026-12-01 (W7-B apply): framesBase64 (3-30 frames, each >= 100 chars)
    // replaced the single replayable frameBase64.
    const fakeFrame = "data:image/jpeg;base64," + "A".repeat(100);
    const result = await caller.kyc.submitLivenessFrame({
      sessionId: 1,
      challengeId: "ch_test_001",
      framesBase64: [fakeFrame, fakeFrame, fakeFrame],
    });
    expect(result.passed).toBe(true);
    expect(result.score).toBeGreaterThan(0.9);
  });

  it("rejects a challengeId that does not match the server-issued one", async () => {
    // 2026-12-01 (W7-B apply): replay/foreign-challenge binding check.
    const caller = makeCaller();
    const fakeFrame = "data:image/jpeg;base64," + "A".repeat(100);
    await expect(
      caller.kyc.submitLivenessFrame({
        sessionId: 1,
        challengeId: "ch_FOREIGN_replay",
        framesBase64: [fakeFrame, fakeFrame, fakeFrame],
      })
    ).rejects.toThrow(/challenge mismatch/i);
  });

  it("fails closed when the engine echoes a different challenge_type (T-W7B-OBS1)", async () => {
    // 2026-12-01 (W7-C): the engine-evaluated type MUST equal the stored
    // livenessMethod-derived type; a mismatch (or missing echo) means the
    // completed challenge is not the issued one → NOT liveness_passed.
    mockEngineComplete.mockResolvedValueOnce({
      passed: true,
      challengeType: "smile", // stored session method derives "head_turn"
      raw: { passed: true },
    });
    const caller = makeCaller();
    const fakeFrame = "data:image/jpeg;base64," + "A".repeat(100);
    const result = await caller.kyc.submitLivenessFrame({
      sessionId: 1,
      challengeId: "ch_test_001",
      framesBase64: [fakeFrame, fakeFrame, fakeFrame],
    });
    expect(result.passed).toBe(false);
  });

  it("fails closed when the engine omits the challenge_type echo (stale engine)", async () => {
    mockEngineComplete.mockResolvedValueOnce({
      passed: true,
      // no challengeType — pre-echo engine build
      raw: { passed: true },
    });
    const caller = makeCaller();
    const fakeFrame = "data:image/jpeg;base64," + "A".repeat(100);
    const result = await caller.kyc.submitLivenessFrame({
      sessionId: 1,
      challengeId: "ch_test_001",
      framesBase64: [fakeFrame, fakeFrame, fakeFrame],
    });
    expect(result.passed).toBe(false);
  });
});

describe("kyc.verifyDocument", () => {
  it("processes a document image and returns OCR results", async () => {
    const caller = makeCaller();
    // imageBase64 must be >= 100 chars; docType must be one of the enum values
    const fakeImage = "data:image/jpeg;base64," + "A".repeat(100);
    const result = await caller.kyc.verifyDocument({
      sessionId: 1,
      imageBase64: fakeImage,
      docType: "NIN",
    });
    expect(result.passed).toBe(true);
    expect(result.extractedName).toBe("Emeka Eze");
    expect(result.confidence).toBeGreaterThan(0.8);
    expect(result.fraudIndicators).toEqual([]);
  });
});

describe("kyc.getStatus", () => {
  it("returns the latest KYC session status for the logged-in agent", async () => {
    const caller = makeCaller();
    const result = await caller.kyc.getStatus();
    expect(result.hasSession).toBe(true);
    expect(result.status).toBe("liveness_passed");
    expect(result.session?.livenessScore).toBe(0.97);
  });
});

describe("kyc.listSessions", () => {
  it("returns paginated KYC sessions for admin", async () => {
    const caller = makeCaller("admin");
    const result = await caller.kyc.listSessions({ page: 1, pageSize: 10 });
    expect(Array.isArray(result.sessions)).toBe(true);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(10);
  });
});
