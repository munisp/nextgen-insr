/**
 * quotaShareCession.ts — 2026-12-05 (W45a): Lemonade-inspired quota-share
 * reinsurance automation + treaty capacity checks.
 *
 * The pre-existing auto-cession hook (autoCession.ts, W5-C) only handles
 * SURPLUS-style cessions (sum insured > retention limit → cede the excess).
 * A QUOTA-SHARE treaty works differently: EVERY risk cedes a fixed
 * percentage (cessionPercentage), and the treaty has a hard capacity
 * (cessionLimit) that must never be exceeded — Lemonade's whole economics
 * depend on never being under-reinsured or over-committed.
 *
 * Money convention (matches routers/reinsurance.ts, W3-B): exact integer
 * kobo, ceded = FLOOR(amount × pct / 100), retained = total − ceded BY
 * CONSTRUCTION so ceded + retained === total, always reconciles.
 *
 * Fail-loud: percentage outside (0, 100] throws (never clamps silently);
 * capacity overflow returns {fits:false} — the caller (autoCession) then
 * refuses the cession with a loud referral reason instead of over-committing
 * the treaty.
 */

export interface QuotaShareCessionInput {
  /** Total premium in exact kobo (integer). */
  premiumKobo: number;
  /** Total sum insured in exact kobo (integer). */
  sumInsuredKobo: number;
  /** Cession percentage, 0 < pct ≤ 100 (e.g. 40 = 40%). */
  cessionPercentage: number;
}

export interface QuotaShareCessionResult {
  cededPremiumKobo: number;
  retainedPremiumKobo: number;
  cededSumInsuredKobo: number;
  retainedSumInsuredKobo: number;
  cessionPercentage: number;
}

/** Compute a quota-share split. Floor-ceded / exact-complement-retained. */
export function computeQuotaShareCession(input: QuotaShareCessionInput): QuotaShareCessionResult {
  const { premiumKobo, sumInsuredKobo, cessionPercentage } = input;
  if (!Number.isInteger(premiumKobo) || premiumKobo < 0) {
    throw new Error(`quota_share_premium_invalid: premiumKobo ${premiumKobo} is not a non-negative integer`);
  }
  if (!Number.isInteger(sumInsuredKobo) || sumInsuredKobo < 0) {
    throw new Error(`quota_share_sum_insured_invalid: sumInsuredKobo ${sumInsuredKobo} is not a non-negative integer`);
  }
  if (!Number.isFinite(cessionPercentage) || cessionPercentage <= 0 || cessionPercentage > 100) {
    throw new Error(
      `quota_share_pct_invalid: cessionPercentage ${cessionPercentage} outside (0, 100] — fail-loud, never clamped`
    );
  }
  const cededPremiumKobo = Math.floor((premiumKobo * cessionPercentage) / 100);
  const cededSumInsuredKobo = Math.floor((sumInsuredKobo * cessionPercentage) / 100);
  return {
    cededPremiumKobo,
    retainedPremiumKobo: premiumKobo - cededPremiumKobo,
    cededSumInsuredKobo,
    retainedSumInsuredKobo: sumInsuredKobo - cededSumInsuredKobo,
    cessionPercentage,
  };
}

export interface TreatyCapacityCheckInput {
  /** Treaty hard capacity in kobo; null = unlimited (facultative/open). */
  cessionLimitKobo: number | null;
  /** Cumulative sum insured already ceded under this treaty (kobo). */
  alreadyCededKobo: number;
  /** The new cession's ceded sum insured (kobo). */
  newCededKobo: number;
}

export interface TreatyCapacityCheck {
  fits: boolean;
  /** Remaining capacity AFTER this cession; null when limit is null. */
  headroomKobo: number | null;
}

/**
 * Check whether a new cession fits inside the treaty capacity. A null
 * limit means unlimited (documented); an exceeded limit is a hard
 * rejection — the platform never over-commits a treaty silently.
 */
export function checkTreatyCapacity(input: TreatyCapacityCheckInput): TreatyCapacityCheck {
  if (input.cessionLimitKobo == null) return { fits: true, headroomKobo: null };
  const after = input.alreadyCededKobo + input.newCededKobo;
  const headroomKobo = input.cessionLimitKobo - after;
  return { fits: after <= input.cessionLimitKobo, headroomKobo };
}
