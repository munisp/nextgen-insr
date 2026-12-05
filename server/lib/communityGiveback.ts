/**
 * communityGiveback.ts — 2026-12-05 (W45b): Lemonade-inspired community
 * giveback economics. Lemonade's giveback returns the leftover premium pool
 * (premiums minus claims, minus reserves, minus an expense allowance) to
 * causes; this module computes that pool from REAL platform books.
 *
 * Pure: no I/O. The proc (communityGiveback.givebackPool) aggregates real
 * totals from premiums / claims_payments / claim_reserves and passes them
 * here; this module only does the math.
 *
 * Honesty contract:
 *   - every input is validated: negative or non-integer inputs throw
 *     (fail-loud) — a silently-massaged pool would misstate what can be
 *     given back;
 *   - the expense allowance is a ratio (basis points) applied BEFORE the
 *     pool is computed — leftover is never computed gross of expenses;
 *   - the pool is floored at 0: a loss-making period yields giveback 0,
 *     honestly (never a negative "pool" that would imply a clawback).
 */

export interface GivebackInput {
  /** Premiums collected in the period, exact kobo. */
  premiumsCollectedKobo: number;
  /** Claims paid in the period, exact kobo. */
  claimsPaidKobo: number;
  /** Reserves held at period end, exact kobo. */
  reservesHeldKobo: number;
  /** Expense allowance in basis points (e.g. 2500 = 25%). */
  expenseRatioBps: number;
}

export interface GivebackResult {
  /** Expense allowance deducted, exact kobo. */
  expenseAllowanceKobo: number;
  /** Distributable pool (floor 0), exact kobo. */
  poolKobo: number;
  /** Loss ratio in basis points (claims / premiums); null if no premiums. */
  lossRatioBps: number | null;
  /** True when the period is loss-making (pool floored to 0). */
  isLossMaking: boolean;
}

export const GIVEBACK_MAX_EXPENSE_RATIO_BPS = 10_000; // 100% — sanity ceiling

/** Compute the giveback pool. Fail-loud on invalid inputs. */
export function computeGiveback(input: GivebackInput): GivebackResult {
  const { premiumsCollectedKobo, claimsPaidKobo, reservesHeldKobo, expenseRatioBps } = input;
  for (const [name, v] of [
    ["premiumsCollectedKobo", premiumsCollectedKobo],
    ["claimsPaidKobo", claimsPaidKobo],
    ["reservesHeldKobo", reservesHeldKobo],
  ] as const) {
    if (!Number.isInteger(v) || v < 0) {
      throw new Error(`giveback_input_invalid: ${name} ${v} is not a non-negative integer kobo value`);
    }
  }
  if (!Number.isInteger(expenseRatioBps) || expenseRatioBps < 0 || expenseRatioBps > GIVEBACK_MAX_EXPENSE_RATIO_BPS) {
    throw new Error(
      `giveback_expense_ratio_invalid: expenseRatioBps ${expenseRatioBps} outside [0, ${GIVEBACK_MAX_EXPENSE_RATIO_BPS}]`
    );
  }
  const expenseAllowanceKobo = Math.floor((premiumsCollectedKobo * expenseRatioBps) / 10_000);
  const raw = premiumsCollectedKobo - claimsPaidKobo - reservesHeldKobo - expenseAllowanceKobo;
  const poolKobo = Math.max(0, raw);
  return {
    expenseAllowanceKobo,
    poolKobo,
    lossRatioBps:
      premiumsCollectedKobo > 0
        ? Math.round((claimsPaidKobo * 10_000) / premiumsCollectedKobo)
        : null,
    isLossMaking: raw < 0,
  };
}
