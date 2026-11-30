/**
 * w5bClaimsIntegrity.test.ts — 2026-12-01 (W5-B) unit tests for the PURE
 * decision functions added/changed by the claims-integrity wave. No DB, no
 * mocks — pure inputs → pure outputs.
 *
 *  - claimFraudGate.parseSettleFraudThreshold (fail-loud config parsing)
 *  - claimExclusions.normalizeExclusionCode / exclusionMatches
 *  - claimSla.lobForCoverageType / resolveClaimSlaTarget /
 *    computeClaimSlaDeadlines
 *  - claimsJourneyPolicy.resolveStpRoute with SEEDED tier shapes (item 5 —
 *    tier routing proof without a DB)
 */
import { describe, expect, it } from "vitest";

import { parseSettleFraudThreshold } from "./lib/claimFraudGate";
import {
  exclusionMatches,
  normalizeExclusionCode,
} from "./lib/claimExclusions";
import {
  computeClaimSlaDeadlines,
  lobForCoverageType,
  resolveClaimSlaTarget,
  type ClaimSlaTarget,
} from "./lib/claimSla";
import { resolveStpRoute, type StpTierConfig } from "./lib/claimsJourneyPolicy";

describe("parseSettleFraudThreshold (W5-B item 1)", () => {
  it("accepts a valid (0,1] threshold", () => {
    expect(parseSettleFraudThreshold("0.66")).toBe(0.66);
    expect(parseSettleFraudThreshold("1")).toBe(1);
  });
  it("fails loud on malformed/out-of-range values", () => {
    for (const bad of ["", "abc", "0", "-0.5", "1.5", "NaN"]) {
      expect(() => parseSettleFraudThreshold(bad)).toThrow(/settle_fraud_threshold_malformed/);
    }
  });
});

describe("claimExclusions matchers (W5-B item 6)", () => {
  it("normalizes codes (lowercase, trim, whitespace → underscore)", () => {
    expect(normalizeExclusionCode("  Motor Theft  Ring ")).toBe("motor_theft_ring");
    expect(normalizeExclusionCode("FIRE")).toBe("fire");
  });
  it("exact match is case/format-insensitive after normalization", () => {
    expect(exclusionMatches("Motor Theft", "motor_theft")).toBe(true);
    expect(exclusionMatches("motor_theft", "  MOTOR THEFT ")).toBe(true);
    expect(exclusionMatches("motor_theft", "fire")).toBe(false);
  });
  it("trailing-* codes are prefix rules", () => {
    expect(exclusionMatches("motor_theft", "motor_*")).toBe(true);
    expect(exclusionMatches("motor_fire", "motor_*")).toBe(true);
    expect(exclusionMatches("fire", "motor_*")).toBe(false);
    expect(exclusionMatches("motor_", "motor_*")).toBe(true); // prefix boundary itself matches
    expect(exclusionMatches("motor", "motor_*")).toBe(false); // missing the literal prefix tail
  });
  it("empty values never match", () => {
    expect(exclusionMatches("", "fire")).toBe(false);
    expect(exclusionMatches("fire", "")).toBe(false);
    expect(exclusionMatches("fire", "*")).toBe(false);
  });
});

describe("claimSla pure functions (W5-B item 4)", () => {
  const targets: ClaimSlaTarget[] = [
    { lob: "life", ackSlaHours: 24, firstResponseSlaHours: 72, settlementSlaDays: 30, escalateToRole: "supervisor" },
    { lob: "non_life", ackSlaHours: 24, firstResponseSlaHours: 72, settlementSlaDays: 90, escalateToRole: "supervisor" },
    { lob: "*", ackSlaHours: 24, firstResponseSlaHours: 72, settlementSlaDays: 90, escalateToRole: "supervisor" },
  ];

  it("classifies LoB from the policy coverage type (NAICOM taxonomy)", () => {
    expect(lobForCoverageType("life")).toBe("life");
    expect(lobForCoverageType("group_life")).toBe("life");
    expect(lobForCoverageType("annuity")).toBe("life");
    expect(lobForCoverageType("motor")).toBe("non_life");
    expect(lobForCoverageType(null)).toBe("non_life");
  });

  it("resolves the LoB target with '*' fallback and fails loud when neither exists", () => {
    expect(resolveClaimSlaTarget(targets, "life").settlementSlaDays).toBe(30);
    expect(resolveClaimSlaTarget(targets, "non_life").settlementSlaDays).toBe(90);
    expect(resolveClaimSlaTarget([targets[2]], "life").lob).toBe("*");
    expect(() => resolveClaimSlaTarget([], "life")).toThrow(/claim_sla_targets_missing/);
  });

  it("computes deadlines from reportedDate (NAICOM windows)", () => {
    const reported = new Date("2026-01-01T00:00:00Z");
    const d = computeClaimSlaDeadlines(reported, targets[0]);
    expect(d.ackDeadlineAt.getTime() - reported.getTime()).toBe(24 * 3_600_000);
    expect(d.firstResponseDeadlineAt.getTime() - reported.getTime()).toBe(72 * 3_600_000);
    expect(d.settlementDeadlineAt.getTime() - reported.getTime()).toBe(30 * 86_400_000);
    const d2 = computeClaimSlaDeadlines(reported, targets[1]);
    expect(d2.settlementDeadlineAt.getTime() - reported.getTime()).toBe(90 * 86_400_000);
  });
});

describe("resolveStpRoute with seeded tiers (W5-B item 5)", () => {
  // The shape migration 0102 seeds per parametric product: cap = product
  // payout, bound = 60 (fraud-detection-go review threshold, 0–100 scale).
  const tiers: StpTierConfig[] = [
    { productId: 42, tierName: "parametric_auto", autoApproveCap: 50_000, maxFraudScore: 60, isActive: true },
  ];

  it("auto-approves within cap with a real score under the bound", () => {
    expect(resolveStpRoute({ claimedAmount: 40_000, initiatedByStaff: true, tiers, productId: 42, fraudScore: 50 })).toBe("auto");
  });
  it("queues when the score exceeds the bound", () => {
    expect(resolveStpRoute({ claimedAmount: 40_000, initiatedByStaff: true, tiers, productId: 42, fraudScore: 61 })).toBe("staff_queue");
  });
  it("queues on a NULL score (fraud service down → never auto-approve)", () => {
    expect(resolveStpRoute({ claimedAmount: 40_000, initiatedByStaff: true, tiers, productId: 42, fraudScore: null })).toBe("staff_queue");
  });
  it("queues above the seeded cap even with a clean score", () => {
    expect(resolveStpRoute({ claimedAmount: 50_001, initiatedByStaff: true, tiers, productId: 42, fraudScore: 10 })).toBe("staff_queue");
  });
  it("an inactive tier does not gate (documents the isActive switch)", () => {
    const inactive = [{ ...tiers[0], isActive: false }];
    // No ACTIVE tier for the product → default ₦200k cap applies, no gate.
    expect(resolveStpRoute({ claimedAmount: 150_000, initiatedByStaff: true, tiers: inactive, productId: 42, fraudScore: null })).toBe("auto");
  });
});
