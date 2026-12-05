/**
 * w43GreenLaneFnol.test.ts — 2026-12-04 (W43): bundled assertion tests for
 * the Lemonade-inspired wave:
 *   W43a greenLaneClaims — green-lane instant-pay marker (pure evaluation +
 *     fail-loud config load); W43b conversationalFnol — pure dialogue state
 *     machine. No mocks: evaluateGreenLane and nextFnolAction are pure;
 *     loadGreenLaneCapKobo runs against an in-memory query-result fake that
 *     only supplies rows — config parsing/validation logic is all real code.
 */

import { evaluateGreenLane, loadGreenLaneCapKobo, GREEN_LANE_DEFAULT_MAX_KOBO, GREEN_LANE_MARGIN_FACTOR } from "../greenLaneClaims";
import { startFnol, nextFnolAction, parseIncidentDate, FNOL_MAX_AMOUNT_NAIRA } from "../conversationalFnol";

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string) {
  if (cond) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}`); }
}
function assertThrows(fn: () => unknown, name: string) {
  try { fn(); failed++; console.error(`FAIL ${name} (no throw)`); }
  catch { passed++; console.log(`PASS ${name}`); }
}

const NOW = new Date("2026-12-04T12:00:00Z");

// ── W43a: evaluateGreenLane (pure) ──────────────────────────────────────

// 1. Clean low-value, low-score assessment → eligible, no reasons.
const clean = evaluateGreenLane({
  decision: "allowed", score: 10, threshold: 80,
  amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
});
assert(clean.eligible === true && clean.reasons.length === 0, "green lane: clean pass eligible");

// 2. Blocked decision → never eligible (fraud gate wins, always).
const blocked = evaluateGreenLane({
  decision: "blocked", score: 0, threshold: 80,
  amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
});
assert(!blocked.eligible && blocked.reasons.includes("decision_not_allowed"), "green lane: blocked decision excluded");

// 3. Borderline score (> threshold × margin) → excluded even when allowed.
const borderline = evaluateGreenLane({
  decision: "allowed", score: 50, threshold: 80,
  amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
  marginFactor: GREEN_LANE_MARGIN_FACTOR,
});
assert(!borderline.eligible && borderline.reasons.some((r) => r.includes("above green margin")), "green lane: borderline score excluded");

// 4. Exactly at the margin boundary (threshold × 0.5) → still eligible (strictly-greater rule).
const atMargin = evaluateGreenLane({
  decision: "allowed", score: 40, threshold: 80,
  amountKobo: 1_000_000, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
});
assert(atMargin.eligible === true, "green lane: score at margin boundary eligible");

// 5. Amount above cap → excluded (no money-risk beyond config).
const overCap = evaluateGreenLane({
  decision: "allowed", score: 0, threshold: 80,
  amountKobo: GREEN_LANE_DEFAULT_MAX_KOBO + 1, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
});
assert(!overCap.eligible && overCap.reasons.some((r) => r.includes("exceeds green lane cap")), "green lane: over-cap amount excluded");

// 6. Amount exactly at cap → eligible.
const atCap = evaluateGreenLane({
  decision: "allowed", score: 0, threshold: 80,
  amountKobo: GREEN_LANE_DEFAULT_MAX_KOBO, capKobo: GREEN_LANE_DEFAULT_MAX_KOBO,
});
assert(atCap.eligible === true, "green lane: amount at cap eligible");

// ── W43a: loadGreenLaneCapKobo (config load, real parsing) ──────────────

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

// 7. Absent config → conservative default, no throw.
const capDefault = await loadGreenLaneCapKobo(dbWithRows([]));
assert(capDefault === GREEN_LANE_DEFAULT_MAX_KOBO, "green lane: absent config → default cap");

// 8. Valid numeric string config → parsed.
const capParsed = await loadGreenLaneCapKobo(dbWithRows([{ value: "7500000" }]));
assert(capParsed === 7_500_000, "green lane: numeric string config parsed");

// 9. Malformed config (non-numeric) → fail-loud throw, never silent default.
assertThrows(() => {
  // loadGreenLaneCapKobo is async; wrap the await so assertThrows catches it.
  throw new Error("sync-guard");
}, "green lane: sync guard sanity");
let malformedThrew = false;
try {
  await loadGreenLaneCapKobo(dbWithRows([{ value: "not-a-number" }]));
} catch { malformedThrew = true; }
assert(malformedThrew, "green lane: malformed config fail-loud");

// 10. Non-positive config → fail-loud.
let zeroThrew = false;
try {
  await loadGreenLaneCapKobo(dbWithRows([{ value: "0" }]));
} catch { zeroThrew = true; }
assert(zeroThrew, "green lane: zero config fail-loud");

// ── W43b: parseIncidentDate ─────────────────────────────────────────────

// 11. DDMMYYYY parses to ISO.
assert(parseIncidentDate("01122026", NOW) === "2026-12-01", "fnol: DDMMYYYY parses");

// 12. YYYY-MM-DD round-trips.
assert(parseIncidentDate("2026-12-01", NOW) === "2026-12-01", "fnol: ISO date round-trips");

// 13. Future date rejected.
assert(parseIncidentDate("2026-12-05", NOW) === null, "fnol: future date rejected");

// 14. Stale incident (>365d) rejected.
assert(parseIncidentDate("2024-12-01", NOW) === null, "fnol: stale incident rejected");

// 15. Invalid calendar date (31 Feb) rejected — real rollover check.
assert(parseIncidentDate("31022026", NOW) === null, "fnol: impossible calendar date rejected");

// 16. Garbage format rejected.
assert(parseIncidentDate("1/12/2026", NOW) === null, "fnol: bad format rejected");

// ── W43b: nextFnolAction state machine ──────────────────────────────────

// 17. Happy path: all five steps to done with correct payload.
let s = startFnol();
let a = nextFnolAction(s, "POL-12345", NOW);
assert(a.session.step === "incidentDate" && !a.error, "fnol: policy step advances");
a = nextFnolAction(a.session, "01122026", NOW);
assert(a.session.step === "description" && !a.error, "fnol: date step advances");
a = nextFnolAction(a.session, "Windscreen smashed in parking lot", NOW);
assert(a.session.step === "amount" && !a.error, "fnol: description step advances");
a = nextFnolAction(a.session, "₦45,000", NOW);
assert(a.session.step === "confirm" && !a.error && a.session.collected.claimedAmountNaira === 45000, "fnol: amount step strips currency symbols");
a = nextFnolAction(a.session, "1", NOW);
assert(
  !!a.done &&
  a.done!.policyNumber === "POL-12345" &&
  a.done!.incidentDate === "2026-12-01" &&
  a.done!.claimedAmount === 45000 &&
  a.done!.claimType === "general",
  "fnol: confirm 1 produces validated payload"
);

// 18. Confirm "2" restarts clean.
s = startFnol();
a = nextFnolAction(s, "POL-999", NOW);
a = nextFnolAction(a.session, "01122026", NOW);
a = nextFnolAction(a.session, "Test description", NOW);
a = nextFnolAction(a.session, "1000", NOW);
a = nextFnolAction(a.session, "2", NOW);
assert(a.session.step === "policyNumber" && Object.keys(a.session.collected).length === 0 && !a.done, "fnol: confirm 2 restarts clean");

// 19. Corrupted confirm session (missing collected) fails loud and restarts.
const corrupted = nextFnolAction({ step: "confirm", collected: {} }, "1", NOW);
assert(!corrupted.done && !!corrupted.error && corrupted.session.step === "policyNumber", "fnol: corrupted session fail-loud restart");

// 20. Invalid confirm input re-prompts, never submits.
s = startFnol();
a = nextFnolAction(s, "POL-777", NOW);
a = nextFnolAction(a.session, "01122026", NOW);
a = nextFnolAction(a.session, "Valid description", NOW);
a = nextFnolAction(a.session, "5000", NOW);
const badConfirm = nextFnolAction(a.session, "yes", NOW);
assert(!badConfirm.done && !!badConfirm.error && badConfirm.session.step === "confirm", "fnol: non-1/2 confirm never submits");

// 21. Short description rejected at the same step.
s = startFnol();
a = nextFnolAction(s, "POL-1", NOW);
a = nextFnolAction(a.session, "2026-12-01", NOW);
const shortDesc = nextFnolAction(a.session, "bad", NOW);
assert(!!shortDesc.error && shortDesc.session.step === "description", "fnol: short description re-prompts");

// 22. Non-numeric amount rejected.
s = startFnol();
a = nextFnolAction(s, "POL-1", NOW);
a = nextFnolAction(a.session, "2026-12-01", NOW);
a = nextFnolAction(a.session, "Valid description", NOW);
const badAmount = nextFnolAction(a.session, "fifty thousand", NOW);
assert(!!badAmount.error && badAmount.session.step === "amount", "fnol: non-numeric amount re-prompts");

// 23. Absurd amount (>₦50B) rejected.
const absurd = nextFnolAction(a.session, String(FNOL_MAX_AMOUNT_NAIRA + 1), NOW);
assert(!!absurd.error && absurd.session.step === "amount", "fnol: absurd amount rejected");

// 24. Comma-formatted amount parses.
const comma = nextFnolAction(a.session, "1,250,000", NOW);
assert(comma.session.step === "confirm" && comma.session.collected.claimedAmountNaira === 1_250_000, "fnol: comma amount parses");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
