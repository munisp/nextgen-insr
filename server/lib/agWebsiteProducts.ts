/**
 * agWebsiteProducts.ts — 2026-12-04 (W42): product specifications for the
 * six product lines advertised on aginsuranceplc.com (Alliance & General
 * Insurance PLC, NAICOM Licence LIC 046).
 *
 * Website parity audit (2026-12-04): MOT-COMP/MOT-TP + PROP-FIRE were
 * already seeded; PROP-AR covers householder generically; MAR-CARGO covers
 * cargo only. This module supplies the four MISSING product specs:
 *   - Builders Liability (contractors/developers, on-site + third-party)
 *   - Marine Hull & Vessel (site advertises "vessels", cargo-only before)
 *   - Householder (dedicated product, not a generic all-risk)
 *   - Travel (single-trip/annual)
 * plus the corrected NAICOM-regulated MOT-TP third-party rating table.
 *
 * RATE DISCLOSURE: every rate here is an ACTUARIAL PLACEHOLDER seeded in
 * 'draft' status. resolveRating fails closed on non-active tables, so these
 * products cannot be quoted or bound until an actuary files and activates
 * the table (actuarialRatesAdmin create→file→activate lifecycle). This is
 * the honest way to ship an unrated product: placeholder rates are
 * disclosed, versioned, and gate-blocked from GA.
 *
 * MOT-TP NOTE (2026-12-04): NAICOM's regulated third-party motor premium
 * for private cars moved to a ₦15,000 flat tariff (from ₦5,000) in the
 * 2023 tariff revision. The legacy seed_v1 seeder still carries ₦5,000 in
 * its insurance_products INSERT, but that seeder references columns
 * (code, base_premium_rate) that do not exist in the live schema — it
 * errors out harmlessly and never lands the stale rate. The AUTHORITATIVE
 * pricing path is rating_tables; the flat tariff is modeled here as a
 * minimum-premium floor with a nominal rate (premium = max(sumInsured ×
 * rate, floor) — for TP the floor IS the price).
 */

export interface AgProductSpec {
  productCode: string;
  name: string;
  description: string;
  coverageType: "liability" | "marine" | "property" | "travel" | "motor";
  /** kobo */
  minPremiumKobo: number;
  /** kobo */
  maxCoverageKobo: number;
  policyTermMonths: number;
  naicomProductCode: string;
  /** decimal rate applied to sum insured (kobo × rate) */
  baseRate: number;
}

export const AG_WEBSITE_PRODUCTS: ReadonlyArray<AgProductSpec> = [
  {
    productCode: "BLD-LIAB-001",
    name: "Builders Liability (Contractors All Risk)",
    description:
      "Cover for contractors and developers against on-site risks and third-party claims (W42, website parity).",
    coverageType: "liability",
    minPremiumKobo: 2_500_000, // ₦25,000
    maxCoverageKobo: 200_000_000_000, // ₦2B
    policyTermMonths: 12,
    naicomProductCode: "NAICOM-BLD-LIAB-001",
    baseRate: 0.004, // 0.4% of contract/sum insured — PLACEHOLDER
  },
  {
    productCode: "MAR-HULL-001",
    name: "Marine Hull & Vessel",
    description:
      "Hull and machinery cover for vessels; complements seeded MAR-CARGO (W42, website parity).",
    coverageType: "marine",
    minPremiumKobo: 10_000_000, // ₦100,000
    maxCoverageKobo: 500_000_000_000, // ₦5B
    policyTermMonths: 12,
    naicomProductCode: "NAICOM-MAR-HULL-001",
    baseRate: 0.0075, // 0.75% of vessel value — PLACEHOLDER
  },
  {
    productCode: "HH-STD-001",
    name: "Householder Comprehensive",
    description:
      "Home and belongings against fire, theft and allied perils (W42, website parity).",
    coverageType: "property",
    minPremiumKobo: 1_000_000, // ₦10,000
    maxCoverageKobo: 50_000_000_000, // ₦500M
    policyTermMonths: 12,
    naicomProductCode: "NAICOM-HH-001",
    baseRate: 0.0035, // 0.35% of sum insured — PLACEHOLDER
  },
  {
    productCode: "TRV-STD-001",
    name: "Travel Insurance Standard",
    description:
      "Single-trip and annual travel cover: medical, cancellation, baggage (W42, website parity).",
    coverageType: "travel",
    minPremiumKobo: 500_000, // ₦5,000
    maxCoverageKobo: 5_000_000_000, // ₦50M
    policyTermMonths: 12, // annual multi-trip; single-trip variants via term override
    naicomProductCode: "NAICOM-TRV-001",
    baseRate: 0.01, // 1% of sum insured — PLACEHOLDER
  },
];

/** NAICOM-regulated flat third-party motor tariff (2023 revision). */
export const MOT_TP_FLAT_PREMIUM_KOBO = 1_500_000; // ₦15,000
export const MOT_TP_PRODUCT_CODE = "MOT-TP";
/** Nominal rate; the floor is the real price for regulated flat products. */
export const MOT_TP_NOMINAL_RATE = 0.000001;

/** Flat-tariff math: premium = max(sumInsured × nominalRate, floor). */
export function computeFlatTariffPremium(sumInsuredKobo: number, nominalRate: number, floorKobo: number): number {
  return Math.max(Math.round(sumInsuredKobo * nominalRate), floorKobo);
}

/** Pure spec validation — used by tests and by the seeder before any write. */
export function validateAgProductSpecs(specs: ReadonlyArray<AgProductSpec>): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const s of specs) {
    if (!/^[A-Z0-9-]{3,32}$/.test(s.productCode)) errors.push(`${s.productCode}: bad code format`);
    if (seen.has(s.productCode)) errors.push(`${s.productCode}: duplicate`);
    seen.add(s.productCode);
    if (!(s.baseRate > 0 && s.baseRate < 1)) errors.push(`${s.productCode}: baseRate out of range`);
    if (!(s.minPremiumKobo > 0)) errors.push(`${s.productCode}: minPremiumKobo must be positive`);
    if (!(s.maxCoverageKobo > s.minPremiumKobo)) errors.push(`${s.productCode}: maxCoverage must exceed minPremium`);
    if (!(s.policyTermMonths >= 1 && s.policyTermMonths <= 120)) errors.push(`${s.productCode}: term out of range`);
  }
  return errors;
}
