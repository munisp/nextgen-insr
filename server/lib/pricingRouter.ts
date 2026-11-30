/**
 * pricingRouter.ts — the routing rule between the TWO pricing engines
 * (W5-A item 2, 2026-11-30).
 *
 * Context (actuary-audit Q2): the platform had two disconnected pricing
 * universes — the legacy filed-rating-table engine (ratingEngine.ts, used
 * by every live quote path) and the actuary engine (Go /v1/rate, reachable
 * only through the orphan actuary.rateQuote procedure). This module is
 * the seam that routes actuary-managed product lines to the actuary
 * engine and everything else to the legacy engine.
 *
 * ROUTING RULE (dated, conservative):
 *   1. A product whose coverageType maps to an act_product_lines row that
 *      EXISTS and isActive is ACTUARY-MANAGED → price ONLY through the
 *      actuary engine. Falling back to legacy tables for a managed line
 *      would rate a managed risk on the wrong filed basis — so when the
 *      actuary engine refuses (no approved rate version / unavailable /
 *      refer / decline) the caller REFERS; it never falls back.
 *   2. Anything else → legacy resolveRating (filed rating_tables, itself
 *      fail-closed).
 *
 * MAPPING (dated, deliberately incomplete): only the coverage types with
 * an UNAMBIGUOUS act_product_line counterpart are mapped. Ambiguous ones
 * (life → term/whole/group/funeral/credit_life?, agriculture →
 * agri_multi_peril vs parametric_crop, marine → hull vs cargo, travel,
 * aviation — no act line) stay on the legacy engine until a product-level
 * actProductLine field lands (ticketed; do not guess a line for a real
 * premium).
 */

import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";

import type { DrizzleDb } from "./ratingEngine";
import {
  getActuaryAdapter,
  ActuaryServiceRefusedError,
  ActuaryServiceUnavailableError,
  type RateResponse,
} from "../actuaryAdapter";
import { koboToNaira } from "./moneyKobo";

/** coverage_type → act_product_line, unambiguous entries only (see header). */
const COVERAGE_TO_ACTUARY_LINE: Record<string, string> = {
  motor: "motor",
  health: "health",
  property: "fire_property",
  group_life: "group_life",
  annuity: "annuity",
  credit: "credit_life",
  micro: "micro",
  liability: "liability",
};

export function actuaryLineForCoverageType(coverageType: string | null | undefined): string | null {
  if (!coverageType) return null;
  return COVERAGE_TO_ACTUARY_LINE[coverageType] ?? null;
}

export interface ActuaryPricingOutcome {
  decision: RateResponse["decision"];
  reasonCodes: string[];
  rateVersion: string;
  /** NGN major units, converted once from the wire's integer kobo. */
  premiumNaira: number;
  totalPremiumKobo: number;
}

/**
 * Returns the actuary engine's pricing for a MANAGED line, or null when
 * the line is not actuary-managed (caller then uses the legacy engine).
 * Throws TRPCError(PRECONDITION_FAILED) carrying the honest refer/decline
 * when the actuary engine refuses — the caller turns that into a referral
 * (never a fabricated premium).
 */
export async function priceViaActuaryIfManaged(args: {
  db: DrizzleDb;
  coverageType: string | null | undefined;
  sumInsured: number;
  quoteRef: string;
  age?: number;
  geoCell?: string;
}): Promise<ActuaryPricingOutcome | null> {
  const line = actuaryLineForCoverageType(args.coverageType);
  if (!line) return null;

  // Managed = act_product_lines row exists and isActive (the same registry
  // the Go service boots its snapshot from).
  const rows = await args.db.execute(
    sql`SELECT 1 FROM act_product_lines WHERE code = ${line} AND "isActive" = true LIMIT 1`
  );
  const managed = (rows as unknown as { rows?: unknown[] }).rows?.length
    ? true
    : Array.isArray(rows) && (rows as unknown[]).length > 0;
  if (!managed) return null;

  const adapter = getActuaryAdapter();
  let result: RateResponse;
  try {
    result = await adapter.rate({
      productLine: line,
      // Only variables with a server-side source of truth are passed; an
      // out-of-domain/missing level resolves to a Go-side MODEL_OUT_OF_
      // DOMAIN referral (honest), never a guessed relativity.
      variables: args.age != null ? { age_band: String(args.age) } : {},
      sumInsured: args.sumInsured,
      exposures: 1,
      geoCell: args.geoCell,
      quoteRef: args.quoteRef,
    });
  } catch (e) {
    if (e instanceof ActuaryServiceRefusedError || e instanceof ActuaryServiceUnavailableError) {
      // Managed line, engine refused/unavailable → honest referral. NO
      // legacy fallback for a managed line (routing rule 1).
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          `Actuarial pricing unavailable for managed line '${line}' (${e.message}). ` +
          `This quote is referred to manual actuarial pricing — no fallback rate is ever applied to a managed line.`,
      });
    }
    throw e;
  }

  if (result.decision !== "accept") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `Actuarial decision '${result.decision}' for line '${line}' (${result.reasonCodes.join(", ") || "no reason codes"}). ` +
        `This quote is referred to manual underwriting — it cannot be priced automatically.`,
    });
  }

  return {
    decision: result.decision,
    reasonCodes: result.reasonCodes,
    rateVersion: result.rateVersion,
    totalPremiumKobo: result.totalPremiumKobo,
    premiumNaira: Number(koboToNaira(result.totalPremiumKobo)),
  };
}
