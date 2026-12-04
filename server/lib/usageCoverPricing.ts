// ── W37 (2026-12-04): usage-cover (sachet) pricing ─────────────────────────
// Trust Dividend "mobility/device beachhead": per-trip / per-day cover must be
// PRICED BY THE RATING ENGINE, not caller-declared. Before W37, activateCover
// persisted whatever premiumAmount the caller sent (recorded-not-collected,
// but still unpriced). This module computes the sachet premium from the
// product's REAL annual rating table and the cover window:
//
//   per-day  = annual base premium / 365, rounded to whole kobo
//   per-trip = per-day × ceil(trip duration in days)  (a trip lasting hours
//              prices as ONE day — no sub-day invented pricing)
//
// An optional rating factor row factorType='usage_cover', factorKey=
// 'daily_loading' multiplies the per-day rate (bounded [0.5, 3.0] — outside
// the band the row is IGNORED, fail-closed to the honest un-loaded rate).
// If the policy's product has no active rating table, pricing throws
// (fail-closed) — an activation is never priced from nothing.

import { logger } from "../_core/logger";

const DAYS_PER_YEAR = 365;
const DAILY_LOADING_MIN = 0.5;
const DAILY_LOADING_MAX = 3.0;

export interface UsageCoverPrice {
  /** Whole-kobo amount for the requested window. */
  premiumKobo: number;
  /** Whole-kobo per-day rate after loading. */
  dailyRateKobo: number;
  /** Days priced (day cover: input days; trip cover: ceil(trip days)). */
  daysPriced: number;
  /** The rating-table version used — provenance for the audit trail. */
  ratingTableVersion: number;
  /** Loading factor applied (1.0 when absent/ignored). */
  dailyLoading: number;
}

interface UsageCoverRatingLike {
  basePremium: number; // annual, NGN (from resolvePremium output)
  premiumAfterFloor: number; // annual NGN after min-premium floor
  version: number;
  appliedFactors: { factorType: string; factorKey: string; value: number }[];
}

/**
 * Pure pricing math — separated from I/O so it is unit-testable without a DB.
 * annualNgn: the product's annual premium in NGN (post-floor).
 * dailyLoading: the (already validated) loading factor.
 */
export function computeSachetPremium(
  annualNgn: number,
  days: number,
  dailyLoading: number
): { premiumKobo: number; dailyRateKobo: number } {
  if (!Number.isFinite(annualNgn) || annualNgn <= 0) {
    throw new Error("annual premium must be positive");
  }
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new Error("days must be an integer in [1, 30]");
  }
  if (!Number.isFinite(dailyLoading) || dailyLoading <= 0) {
    throw new Error("daily loading must be positive");
  }
  const dailyRateKobo = Math.max(1, Math.round((annualNgn / DAYS_PER_YEAR) * 100 * dailyLoading));
  return { premiumKobo: dailyRateKobo * days, dailyRateKobo };
}

/** Extract and bound the optional usage_cover daily_loading factor. */
export function dailyLoadingFromFactors(
  factors: { factorType: string; factorKey: string; value: number }[]
): number {
  const row = factors.find(
    (f) => f.factorType === "usage_cover" && f.factorKey === "daily_loading"
  );
  if (!row || !Number.isFinite(row.value)) return 1.0;
  if (row.value < DAILY_LOADING_MIN || row.value > DAILY_LOADING_MAX) {
    // Out-of-band row = data error; ignore it loudly rather than pricing off
    // a corrupt factor (same fail-closed pattern as telematics 0.70–1.30).
    // pino signature is (obj, msg) — message-first trips TS2769 (W37 CI cycle 1).
    logger.warn(
      { value: row.value, band: [DAILY_LOADING_MIN, DAILY_LOADING_MAX] },
      "[usageCoverPricing] daily_loading out of band, ignored"
    );
    return 1.0;
  }
  return row.value;
}

/** Price a day-window activation from a resolved annual rating. */
export function priceDayCover(rating: UsageCoverRatingLike, days: number): UsageCoverPrice {
  const dailyLoading = dailyLoadingFromFactors(rating.appliedFactors);
  const { premiumKobo, dailyRateKobo } = computeSachetPremium(rating.premiumAfterFloor, days, dailyLoading);
  return { premiumKobo, dailyRateKobo, daysPriced: days, ratingTableVersion: rating.version, dailyLoading };
}

/** Price a trip-window activation: hours price as one whole day. */
export function priceTripCover(
  rating: UsageCoverRatingLike,
  tripStartedAt: Date,
  tripEndedAt: Date
): UsageCoverPrice {
  const ms = tripEndedAt.getTime() - tripStartedAt.getTime();
  if (!(ms > 0)) throw new Error("trip end must be after trip start");
  const days = Math.min(30, Math.max(1, Math.ceil(ms / (24 * 3600 * 1000))));
  return priceDayCover(rating, days);
}

/** Caller-confirmation tolerance: one kobo. */
export function premiumMatchesCaller(computedKobo: number, callerNgn: number | undefined): boolean {
  if (callerNgn == null) return true;
  return Math.abs(Math.round(callerNgn * 100) - computedKobo) <= 1;
}
