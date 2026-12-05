/**
 * w43GreenLaneFnol.test.ts — 2026-12-04 (W43, cycle-3 fix): vitest format
 * (cycle-1/2 used a plain assertion script which vitest rejects with
 * "No test suite found"). Same 29 assertions, honest-contract — no mocks:
 * evaluateGreenLane and nextFnolAction are pure; loadGreenLaneCapKobo runs
 * against an in-memory row-supplying fake so the config parsing/validation
 * logic under test is the real code.
 */

import { describe, expect, it } from "vitest";

import {
  evaluateGreenLane,
  loadGreenLaneCapKobo,
  GREEN_LANE_DEFAULT_MAX_KOBO,
  GREEN_LANE_MARGIN_FACTOR,
} from "../greenLaneClaims";
import {
  startFnol,
  nextFnolAction,
  parseIncidentDate,
  FNOL_MAX_AMOUNT_NAIRA,
} from "../conversationalFnol";

const NOW = new Date("2026-12-04T12:00:00Z");

// Minimal row-supplying fake: select().from(systemConfig).where(...) → rows.
function dbWithRows(rows: Array<{ value: unknown }>) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => rows }),
      }),
    }),
  } as never;
}

describe("W43a greenLaneClaims.evaluateGreenLane (pure)", () => {
  it("clean low-value low-score assessment is eligible with no reasons", () => {
    const r = evaluateGreenLane({
      decision: "allowed", score: 10, threshold: 80,
      amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
    });
    expect(r.eligible).toBe(true);
    expect(r.reasons).toEqual([]);
  });

  it("blocked decision is never eligible — the fraud gate always wins", () => {
    const r = evaluateGreenLane({
      decision: "blocked", score: 0, threshold: 80,
      amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain("decision_not_allowed");
  });

  it("borderline score (> threshold × margin) is excluded even when allowed", () => {
    const r = evaluateGreenLane({
      decision: "allowed", score: 50, threshold: 80,
      amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
      marginFactor: GREEN_LANE_MARGIN_FACTOR,
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons.some((s) => s.includes("above green margin"))).toBe(true);
  });

  it("score exactly at the margin boundary stays eligible (strictly-greater rule)", () => {
    const r = evaluateGreenLane({
      decision: "allowed", score: 40, threshold: 80,
      amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
    });
    expect(r.eligible).toBe(true);
  });

  it("amount above cap is excluded — no money-risk beyond config", () => {
    const r = evaluateGreenLane({
      decision: "allowed", score: 0, threshold: 80,
      amountKobo: GREEN_LANE_DEFAULT_MAX_KOBO + 1, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons.some((s) => s.includes("exceeds green lane cap"))).toBe(true);
  });

  it("amount exactly at the cap stays eligible", () => {
    const r = evaluateGreenLane({
      decision: "allowed", score: 0, threshold: 80,
      amountKobo: GREEN_LANE_DEFAULT_MAX_KOBO, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
    });
    expect(r.eligible).toBe(true);
  });
});

describe("W43a loadGreenLaneCapKobo (config load, real parsing)", () => {
  it("absent config falls back to the conservative default without throwing", async () => {
    expect(await loadGreenLaneCapKobo(dbWithRows([]))).toBe(GREEN_LANE_DEFAULT_MAX_KOBO);
  });

  it("valid numeric string config is parsed", async () => {
    expect(await loadGreenLaneCapKobo(dbWithRows([{ value: "7500000" }]))).toBe(7_500_000);
  });

  it("malformed (non-numeric) config throws — fail-loud, never a silent default", async () => {
    await expect(loadGreenLaneCapKobo(dbWithRows([{ value: "not-a-number" }]))).rejects.toThrow();
  });

  it("non-positive config throws — fail-loud", async () => {
    await expect(loadGreenLaneCapKobo(dbWithRows([{ value: "0" }]))).rejects.toThrow();
  });
});

describe("W43b parseIncidentDate", () => {
  it("parses DDMMYYYY to ISO", () => {
    expect(parseIncidentDate("01122026", NOW)).toBe("2026-12-01");
  });
  it("round-trips YYYY-MM-DD", () => {
    expect(parseIncidentDate("2026-12-01", NOW)).toBe("2026-12-01");
  });
  it("rejects future dates", () => {
    expect(parseIncidentDate("2026-12-05", NOW)).toBeNull();
  });
  it("rejects stale incidents (>365d)", () => {
    expect(parseIncidentDate("2024-12-01", NOW)).toBeNull();
  });
  it("rejects impossible calendar dates (31 Feb) — real rollover check", () => {
    expect(parseIncidentDate("31022026", NOW)).toBeNull();
  });
  it("rejects garbage formats", () => {
    expect(parseIncidentDate("1/12/2026", NOW)).toBeNull();
  });
});

describe("W43b nextFnolAction state machine", () => {
  it("happy path drives all five steps to a validated payload", () => {
    let s = startFnol();
    let a = nextFnolAction(s, "POL-12345", NOW);
    expect(a.session.step).toBe("incidentDate");
    expect(a.error).toBeUndefined();
    a = nextFnolAction(a.session, "01122026", NOW);
    expect(a.session.step).toBe("description");
    expect(a.error).toBeUndefined();
    a = nextFnolAction(a.session, "Windscreen smashed in parking lot", NOW);
    expect(a.session.step).toBe("amount");
    expect(a.error).toBeUndefined();
    a = nextFnolAction(a.session, "₦45,000", NOW);
    expect(a.session.step).toBe("confirm");
    expect(a.error).toBeUndefined();
    expect(a.session.collected.claimedAmountNaira).toBe(45000);
    a = nextFnolAction(a.session, "1", NOW);
    expect(a.done).toBeDefined();
    expect(a.done!.policyNumber).toBe("POL-12345");
    expect(a.done!.incidentDate).toBe("2026-12-01");
    expect(a.done!.claimedAmount).toBe(45000);
    expect(a.done!.claimType).toBe("general");
  });

  it("confirm 2 restarts with a clean session", () => {
    let a = nextFnolAction(startFnol(), "POL-999", NOW);
    a = nextFnolAction(a.session, "01122026", NOW);
    a = nextFnolAction(a.session, "Test description", NOW);
    a = nextFnolAction(a.session, "1000", NOW);
    a = nextFnolAction(a.session, "2", NOW);
    expect(a.session.step).toBe("policyNumber");
    expect(Object.keys(a.session.collected)).toHaveLength(0);
    expect(a.done).toBeUndefined();
  });

  it("corrupted confirm session (missing collected fields) fails loud and restarts", () => {
    const a = nextFnolAction({ step: "confirm", collected: {} }, "1", NOW);
    expect(a.done).toBeUndefined();
    expect(a.error).toBeDefined();
    expect(a.session.step).toBe("policyNumber");
  });

  it("non-1/2 confirm input re-prompts and never submits", () => {
    let a = nextFnolAction(startFnol(), "POL-777", NOW);
    a = nextFnolAction(a.session, "01122026", NOW);
    a = nextFnolAction(a.session, "Valid description", NOW);
    a = nextFnolAction(a.session, "5000", NOW);
    const bad = nextFnolAction(a.session, "yes", NOW);
    expect(bad.done).toBeUndefined();
    expect(bad.error).toBeDefined();
    expect(bad.session.step).toBe("confirm");
  });

  it("short description is rejected at the same step", () => {
    let a = nextFnolAction(startFnol(), "POL-1", NOW);
    a = nextFnolAction(a.session, "2026-12-01", NOW);
    const short = nextFnolAction(a.session, "bad", NOW);
    expect(short.error).toBeDefined();
    expect(short.session.step).toBe("description");
  });

  it("non-numeric amount is rejected", () => {
    let a = nextFnolAction(startFnol(), "POL-1", NOW);
    a = nextFnolAction(a.session, "2026-12-01", NOW);
    a = nextFnolAction(a.session, "Valid description", NOW);
    const bad = nextFnolAction(a.session, "fifty thousand", NOW);
    expect(bad.error).toBeDefined();
    expect(bad.session.step).toBe("amount");
  });

  it("absurd amount (>₦50B) is rejected", () => {
    let a = nextFnolAction(startFnol(), "POL-1", NOW);
    a = nextFnolAction(a.session, "2026-12-01", NOW);
    a = nextFnolAction(a.session, "Valid description", NOW);
    const absurd = nextFnolAction(a.session, String(FNOL_MAX_AMOUNT_NAIRA + 1), NOW);
    expect(absurd.error).toBeDefined();
    expect(absurd.session.step).toBe("amount");
  });

  it("comma-formatted amount parses", () => {
    let a = nextFnolAction(startFnol(), "POL-1", NOW);
    a = nextFnolAction(a.session, "2026-12-01", NOW);
    a = nextFnolAction(a.session, "Valid description", NOW);
    const comma = nextFnolAction(a.session, "1,250,000", NOW);
    expect(comma.session.step).toBe("confirm");
    expect(comma.session.collected.claimedAmountNaira).toBe(1_250_000);
  });
});
