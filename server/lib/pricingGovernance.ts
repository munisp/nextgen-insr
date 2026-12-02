/**
 * pricingGovernance.ts — W25 (2026-12-04) pricing deviation gate.
 *
 * Shared helper used by ALL bind paths (insuranceWorkflows.bindPolicy,
 * memberCheckout.bindQuoteForCheckout, embeddedPartnerFactory.*).
 *
 * RULES (dated, fail-closed):
 *   1. Extract the reference premium from the quote's pricing provenance:
 *      • engine === "rating_tables" → reference = ratingEnginePremium
 *      • engine === "actuary"      → reference = actuaryPremium
 *      • any other engine / missing provenance / missing reference premium
 *        → reference = undefined (treated as deviation — fail-closed)
 *   2. If reference premium is undefined OR |quotePremium - reference| > ₦0.01,
 *      the quote has a pricing deviation.
 *   3. A deviation REQUIRES a pricing_override_signoffs row for this quoteId.
 *      No row → bind is BLOCKED.
 *   4. The helper returns a result so the CALLER decides the exact error
 *      message (staff = "refer for sign-off"; member = "re-quote").
 *
 * No mocks on the production path. The audit row is written by the CALLER
 * so the action/resource/resourceId match the caller's context.
 */
import { eq } from "drizzle-orm";
import { pricingOverrideSignoffs } from "../../drizzle/schema.uw";
import type { DrizzleDb } from "./ratingEngine";

export interface PricingGovernanceResult {
  /** true when the quote premium deviates from the reference AND no sign-off exists */
  blocked: boolean;
  /** true when the quote premium deviates from the reference (regardless of sign-off) */
  hasDeviation: boolean;
  /** the reference premium extracted from provenance, or null when none exists */
  referencePremium: number | null;
  /** deviation percentage, null when no reference exists */
  deviationPct: number | null;
  /** human-readable reason for the block */
  reason: string;
}

function extractReferencePremium(metadata: unknown): number | null {
  const m = metadata as {
    pricing?: {
      engine?: string;
      ratingEnginePremium?: unknown;
      actuaryPremium?: unknown;
    } | null;
  } | null;
  const pricing = m?.pricing;
  if (!pricing) return null;

  if (pricing.engine === "rating_tables") {
    const ref = Number(pricing.ratingEnginePremium ?? NaN);
    return Number.isFinite(ref) ? ref : null;
  }
  if (pricing.engine === "actuary") {
    const ref = Number(pricing.actuaryPremium ?? NaN);
    return Number.isFinite(ref) ? ref : null;
  }
  // Unknown engine or missing reference → fail-closed (null = deviation signal)
  return null;
}

/**
 * Check whether a quote's premium is governed (no deviation, or deviation
 * with a valid sign-off). Returns a PricingGovernanceResult; the CALLER
 * throws or proceeds based on `blocked`.
 */
export async function checkPricingGovernance(
  db: DrizzleDb,
  quoteId: number,
  quotePremium: number,
  metadata: unknown
): Promise<PricingGovernanceResult> {
  const referencePremium = extractReferencePremium(metadata);

  // Fail-closed: no reference premium in provenance = treat as deviation.
  if (referencePremium == null) {
    const [signoff] = await db
      .select()
      .from(pricingOverrideSignoffs)
      .where(eq(pricingOverrideSignoffs.quoteId, quoteId))
      .limit(1);
    if (signoff) {
      return {
        blocked: false,
        hasDeviation: true,
        referencePremium: null,
        deviationPct: null,
        reason: "Pricing override sign-off exists (no reference premium in provenance)",
      };
    }
    return {
      blocked: true,
      hasDeviation: true,
      referencePremium: null,
      deviationPct: null,
      reason: "Quote has no pricing provenance (reference premium missing) — pricing override sign-off required",
    };
  }

  const delta = Math.abs(quotePremium - referencePremium);
  if (delta <= 0.01) {
    return {
      blocked: false,
      hasDeviation: false,
      referencePremium,
      deviationPct: null,
      reason: "Premium matches reference",
    };
  }

  const deviationPct = Number(((delta / referencePremium) * 100).toFixed(2));
  const [signoff] = await db
    .select()
    .from(pricingOverrideSignoffs)
    .where(eq(pricingOverrideSignoffs.quoteId, quoteId))
    .limit(1);

  if (signoff) {
    return {
      blocked: false,
      hasDeviation: true,
      referencePremium,
      deviationPct,
      reason: `Pricing deviation ${deviationPct}% approved by ${signoff.approvedByTier}`,
    };
  }

  return {
    blocked: true,
    hasDeviation: true,
    referencePremium,
    deviationPct,
    reason: `Premium ₦${quotePremium.toLocaleString()} deviates ${deviationPct}% from reference ₦${referencePremium.toLocaleString()} — pricing override sign-off required`,
  };
}
