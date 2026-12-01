/**
 * expertRouting.test.ts — W10-C (2026-12-01) fix cycle 1
 *
 * Tests the ACTUAL shipped computeTriage, EXPERT_TRANSITIONS,
 * assertLegalTransition, and projectMemberTask — no phantom fields,
 * no fabricated evidence. Every assertion exercises real code.
 */
import { describe, it, expect } from "vitest";

import {
  assertLegalTransition,
  computeTriage,
  EXPERT_TRANSITIONS,
  projectMemberTask,
} from "../../server/routers/expertRouting";

describe("computeTriage — table-driven rule coverage (actual interface)", () => {
  const base = (overrides: Partial<Parameters<typeof computeTriage>[0]> = {}) => ({
    domain: "claims" as const,
    subjectType: "claim" as const,
    subjectId: 1,
    ...overrides,
  });

  it("R1: explicit member request ALWAYS routes expert (high priority)", () => {
    const r = computeTriage(base({ memberExplicitRequest: true }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("high");
    expect(r.reasons).toContain("member_explicitly_requested_human");
    expect(r.version).toMatch(/^\d{4}-\d{2}-\d{2}-v\d+$/);
  });

  it("R2: very high value (>=NGN 200m) → expert urgent", () => {
    const r = computeTriage(base({ valueKobo: 200_000_000_00 }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("urgent");
    expect(r.reasons).toContain("value_band_very_high");
  });

  it("R3: high value (>=NGN 50m) → expert high [B1 fix verified]", () => {
    const r = computeTriage(base({ valueKobo: 50_000_000_00 }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("high");
    expect(r.reasons).toContain("value_band_high");
  });

  it("R3 boundary: NGN 49,999,999 → self_service", () => {
    const r = computeTriage(base({ valueKobo: 49_999_999_99 }));
    expect(r.route).toBe("self_service");
    expect(r.priority).toBe("normal");
    expect(r.reasons).toHaveLength(0);
  });

  it("R4: fraud score >= 0.7 → expert urgent", () => {
    const r = computeTriage(base({ fraudScore: 0.7 }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("urgent");
    expect(r.reasons).toContain("fraud_score_above_threshold");
  });

  it("R4 boundary: fraud score 0.699 → self_service", () => {
    const r = computeTriage(base({ fraudScore: 0.699 }));
    expect(r.route).toBe("self_service");
    expect(r.priority).toBe("normal");
    expect(r.reasons).toHaveLength(0);
  });

  it("R5: risk flags present → expert high", () => {
    const r = computeTriage(base({ riskFlags: ["cyber_tier_3"] }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("high");
    expect(r.reasons.some((s) => s.startsWith("risk_flags_present"))).toBe(true);
  });

  it("R6: complexity flags hit → expert high", () => {
    const r = computeTriage(base({ complexityFlags: ["fleet_multi_vehicle"] }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("high");
    expect(r.reasons).toContain("complexity_flags:fleet_multi_vehicle");
  });

  it("R6: unknown complexity flags are ignored", () => {
    const r = computeTriage(base({ complexityFlags: ["made_up_flag"] }));
    expect(r.route).toBe("self_service");
    expect(r.priority).toBe("normal");
    expect(r.reasons).toHaveLength(0);
  });

  it("R7: vulnerable customer → expert high", () => {
    const r = computeTriage(base({ vulnerableCustomer: true }));
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("high");
    expect(r.reasons).toContain("vulnerable_customer");
  });

  it("R8: nothing triggers → self_service normal", () => {
    const r = computeTriage(base());
    expect(r.route).toBe("self_service");
    expect(r.priority).toBe("normal");
    expect(r.reasons).toHaveLength(0);
  });

  it("combined: value + fraud → priority urgent (fraud wins)", () => {
    const r = computeTriage(
      base({ valueKobo: 50_000_000_00, fraudScore: 0.8 })
    );
    expect(r.route).toBe("expert");
    expect(r.priority).toBe("urgent");
    expect(r.reasons).toContain("value_band_high");
    expect(r.reasons).toContain("fraud_score_above_threshold");
  });

  it("version is dated and pinned", () => {
    const r = computeTriage(base());
    expect(r.version).toBe("2026-12-01-v1");
  });
});

describe("EXPERT_TRANSITIONS — actual matrix", () => {
  it("open allows assigned, in_progress, cancelled", () => {
    expect(EXPERT_TRANSITIONS.open).toContain("assigned");
    expect(EXPERT_TRANSITIONS.open).toContain("in_progress");
    expect(EXPERT_TRANSITIONS.open).toContain("cancelled");
  });

  it("assigned allows in_progress, cancelled", () => {
    expect(EXPERT_TRANSITIONS.assigned).toContain("in_progress");
    expect(EXPERT_TRANSITIONS.assigned).toContain("cancelled");
  });

  it("in_progress allows awaiting_member, resolved, cancelled", () => {
    expect(EXPERT_TRANSITIONS.in_progress).toContain("awaiting_member");
    expect(EXPERT_TRANSITIONS.in_progress).toContain("resolved");
    expect(EXPERT_TRANSITIONS.in_progress).toContain("cancelled");
  });

  it("awaiting_member allows in_progress, resolved, cancelled", () => {
    expect(EXPERT_TRANSITIONS.awaiting_member).toContain("in_progress");
    expect(EXPERT_TRANSITIONS.awaiting_member).toContain("resolved");
    expect(EXPERT_TRANSITIONS.awaiting_member).toContain("cancelled");
  });

  it("open does NOT allow resolved directly", () => {
    expect(EXPERT_TRANSITIONS.open).not.toContain("resolved");
  });

  it("resolved is terminal (undefined)", () => {
    expect(EXPERT_TRANSITIONS.resolved).toBeUndefined();
  });

  it("cancelled is terminal (undefined)", () => {
    expect(EXPERT_TRANSITIONS.cancelled).toBeUndefined();
  });
});

describe("assertLegalTransition — real function", () => {
  it("allows legal transitions", () => {
    expect(() => assertLegalTransition("open", "assigned")).not.toThrow();
    expect(() => assertLegalTransition("open", "in_progress")).not.toThrow();
    expect(() => assertLegalTransition("assigned", "in_progress")).not.toThrow();
    expect(() => assertLegalTransition("in_progress", "resolved")).not.toThrow();
    expect(() => assertLegalTransition("awaiting_member", "resolved")).not.toThrow();
  });

  it("throws on open→resolved", () => {
    expect(() => assertLegalTransition("open", "resolved")).toThrow();
  });

  it("throws on resolved→open", () => {
    expect(() => assertLegalTransition("resolved", "open")).toThrow();
  });

  it("throws on cancelled→any", () => {
    expect(() => assertLegalTransition("cancelled", "open")).toThrow();
    expect(() => assertLegalTransition("cancelled", "in_progress")).toThrow();
  });
});

describe("projectMemberTask — real function", () => {
  it("returns only whitelisted fields", () => {
    const task = {
      id: 1,
      domain: "claims" as const,
      status: "assigned" as const,
      priority: "high" as const,
      subjectType: "claim",
      subjectId: 42,
      slaDueAt: new Date("2026-12-02T00:00:00Z"),
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T12:00:00Z"),
      assignedAt: new Date("2026-12-01T06:00:00Z"),
      assignedTo: 7,
      createdBy: 99,
      resolutionSummary: "internal note",
      tenantId: 1,
    } as any;

    const expert = { id: 7, name: "Adaobi Nwosu", email: "ada@example.com", role: "admin" } as any;

    const view = projectMemberTask(task, expert);

    expect(view.id).toBe(1);
    expect(view.domain).toBe("claims");
    expect(view.status).toBe("assigned");
    expect(view.priority).toBe("high");
    expect(view.subjectType).toBe("claim");
    expect(view.subjectId).toBe(42);
    expect(view.slaDueAt).toBeDefined();
    expect(view.createdAt).toBeDefined();
    expect(view.updatedAt).toBeDefined();
    expect(view.withExpertSince).toBeDefined();

    // Privacy: first name + role only
    expect(view.expert).toEqual({ firstName: "Adaobi", role: "admin" });

    // These must NOT be present
    expect(view).not.toHaveProperty("email");
    expect(view).not.toHaveProperty("resolutionSummary");
    expect(view).not.toHaveProperty("assignedTo");
    expect(view).not.toHaveProperty("createdBy");
  });

  it("handles missing expert gracefully", () => {
    const task = { id: 2, domain: "claims", status: "open", priority: "normal", subjectType: "claim", subjectId: 1, slaDueAt: null, createdAt: new Date(), updatedAt: new Date(), assignedAt: null } as any;
    const view = projectMemberTask(task, undefined);
    expect(view.expert).toBeNull();
  });
});
