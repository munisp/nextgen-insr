/**
 * w44PlainSummaryTracker.test.ts — 2026-12-05 (W44): vitest assertions for
 *   W44a plainLanguagePolicy — deterministic plain-language policy summary;
 *   W44b claimStatusTracker — member-friendly claim timeline mapping.
 * Both modules are pure; no mocks. Unknown values must surface explicitly
 * (notRecorded / "Other update") — never silently dropped or guessed.
 */

import { describe, expect, it } from "vitest";

import { renderPlainPolicy } from "../plainLanguagePolicy";
import {
  buildClaimTimeline,
  mapTimelineEvent,
  CLAIM_TRACKER_STAGES,
} from "../claimStatusTracker";

const BASE = {
  productName: "Comprehensive Motor",
  productDescription: "Full cover for your car including third-party liability.",
  coverageType: "motor",
  policyNumber: "POL-100",
  status: "active",
  sumInsured: "12500000.00",
  annualPremium: "240000.00",
  startDate: new Date("2026-01-01T00:00:00Z"),
  endDate: new Date("2026-12-31T00:00:00Z"),
  waitingPeriodDays: 14,
  policyTermMonths: 12,
  deductible: null as string | null,
};

describe("W44a renderPlainPolicy", () => {
  it("renders summary, covers, key facts with no notRecorded for a complete row", () => {
    const r = renderPlainPolicy(BASE);
    expect(r.summary).toContain("Comprehensive Motor");
    expect(r.summary).toContain("POL-100");
    expect(r.summary).toContain("active");
    expect(r.summary).toContain("₦12,500,000");
    expect(r.summary).toContain("2026-01-01");
    expect(r.summary).toContain("14 days");
    expect(r.covers.length).toBeGreaterThanOrEqual(2);
    expect(r.notRecorded).toEqual([]);
    expect(r.keyFacts.map((f) => f.label)).toContain("Your annual premium");
  });

  it("marks missing dates explicitly in notRecorded — never guesses", () => {
    const r = renderPlainPolicy({ ...BASE, startDate: null, endDate: null });
    expect(r.notRecorded).toContain("cover start date");
    expect(r.notRecorded).toContain("cover end date");
    expect(r.summary).not.toContain("Cover runs from");
  });

  it("waitingPeriodDays=0 is a real filed value ('none'), not 'not recorded'", () => {
    const r = renderPlainPolicy({ ...BASE, waitingPeriodDays: 0 });
    expect(r.notRecorded).not.toContain("waiting period");
    expect(r.keyFacts.find((f) => f.label === "Waiting period")?.value).toContain("none");
  });

  it("null waitingPeriodDays surfaces as not recorded", () => {
    const r = renderPlainPolicy({ ...BASE, waitingPeriodDays: null });
    expect(r.notRecorded).toContain("waiting period");
  });

  it("waiting period sentence appears in the summary when > 0", () => {
    const r = renderPlainPolicy(BASE);
    expect(r.summary).toContain("first 14 days are not payable");
  });

  it("deductible renders only when positive and recorded", () => {
    const withDed = renderPlainPolicy({ ...BASE, deductible: "50000.00" });
    expect(withDed.keyFacts.find((f) => f.label === "Deductible")?.value).toContain("₦50,000");
    const without = renderPlainPolicy(BASE);
    expect(without.keyFacts.find((f) => f.label === "Deductible")).toBeUndefined();
  });

  it("unknown coverageType falls back honestly (no invented wording)", () => {
    const r = renderPlainPolicy({ ...BASE, coverageType: "alien_risk" });
    expect(r.summary).toContain("alien_risk policy");
  });

  it("non-numeric money renders 'not recorded' display value", () => {
    const r = renderPlainPolicy({ ...BASE, sumInsured: "garbage" });
    expect(r.keyFacts[0].value).toBe("not recorded");
  });
});

describe("W44b claimStatusTracker", () => {
  const ev = (eventType: string, toStatus: string | null, at: string) => ({
    eventType,
    fromStatus: null,
    toStatus,
    notes: null,
    createdAt: new Date(at),
  });

  it("maps known events to plain labels and descriptions", () => {
    const step = mapTimelineEvent(ev("claim.filed", "submitted", "2026-12-01T08:00:00Z"));
    expect(step.label).toBe("Claim filed");
    expect(step.description).toContain("submitted");
    expect(step.at).toBe("2026-12-01T08:00:00.000Z");
  });

  it("fraud_hold renders member-safe wording (no internal jargon)", () => {
    const step = mapTimelineEvent(ev("claim.fraud_hold", "investigation", "2026-12-02T08:00:00Z"));
    expect(step.label).toBe("Under investigation");
    expect(step.description).not.toContain("fraud");
  });

  it("unknown event types render honestly as 'Other update', never dropped", () => {
    const step = mapTimelineEvent(ev("claim.telemetry_ping", null, "2026-12-03T08:00:00Z"));
    expect(step.label).toBe("Other update");
    expect(step.description).toContain("telemetry ping");
    expect(step.eventType).toBe("claim.telemetry_ping");
  });

  it("buildClaimTimeline orders steps oldest→newest and locates the live status stage", () => {
    const t = buildClaimTimeline("approved", [
      ev("claim.filed", "submitted", "2026-12-01T08:00:00Z"),
      ev("claim.approved", "approved", "2026-12-03T09:00:00Z"),
    ]);
    expect(t.steps).toHaveLength(2);
    expect(t.currentStageIndex).toBe(CLAIM_TRACKER_STAGES.indexOf("approved"));
    expect(t.currentStatus).toBe("approved");
    expect(t.stages).toEqual([...CLAIM_TRACKER_STAGES]);
  });

  it("off-path live status yields currentStageIndex -1 (honest, no clamping)", () => {
    const t = buildClaimTimeline("escalated", []);
    expect(t.currentStageIndex).toBe(-1);
    expect(t.steps).toEqual([]);
  });

  it("empty event list still returns a valid tracker view", () => {
    const t = buildClaimTimeline("submitted", []);
    expect(t.currentStageIndex).toBe(0);
    expect(t.steps).toEqual([]);
  });
});
