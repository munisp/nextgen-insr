/**
 * declinatureCodes.ts — §12 Declinature Taxonomy definitions (2026-12-02 W14)
 *
 * Six families + uncoded bucket. D7 denominator rule encoded here:
 *   paid ÷ (paid + declines coded C, D, F, L)
 * E-share gaming test: D7 and E-share published together.
 * Two-person rule: amount > ₦100,000 (10,000,000 kobo) requires second_coder.
 */

export const DECLINATURE_FAMILIES = [
  { code: "C", name: "Coverage", description: "Claim outside policy terms or sum insured", entersD7: true },
  { code: "D", name: "Documentation", description: "Missing or insufficient evidence (curable)", entersD7: true },
  { code: "E", name: "Process / Customer-driven", description: "Withdrawal, non-response, cooling-off", entersD7: false },
  { code: "F", name: "Fraud", description: "Material misrepresentation or staged loss", entersD7: true },
  { code: "L", name: "Legal / Policy-legal", description: "Regulatory bar or exclusion clause", entersD7: true },
  { code: "U", name: "Uncoded", description: "Control failure, pending classification", entersD7: false },
] as const;

export const D7_DENOMINATOR_FAMILIES: readonly string[] = ["C", "D", "F", "L"];
export const TWO_PERSON_THRESHOLD_KOBO = 100_000 * 100;

// 2026-12-02 W14: spec §12 says declines ABOVE ₦100,000 require a second
// coder — strictly greater than, not greater-than-or-equal. Exactly
// ₦100,000.00 (10,000,000 kobo) is handled by a single coder.
export function requiresSecondCoder(amountKobo: number): boolean {
  if (!Number.isSafeInteger(amountKobo)) {
    throw new Error("requiresSecondCoder: non-integer kobo (fail-closed)");
  }
  return amountKobo > TWO_PERSON_THRESHOLD_KOBO;
}

export function entersD7(familyCode: string): boolean {
  return D7_DENOMINATOR_FAMILIES.includes(familyCode);
}

export function validateDeclineCodes(
  primaryCode: string,
  secondaryCode1: string | null | undefined,
  secondaryCode2: string | null | undefined,
  validCodes: Set<string>
): string[] {
  const errors: string[] = [];
  if (!validCodes.has(primaryCode)) {
    errors.push(`Primary code '${primaryCode}' is not a valid declinature code`);
  }
  if (secondaryCode1 && !validCodes.has(secondaryCode1)) {
    errors.push(`Secondary code 1 '${secondaryCode1}' is not a valid declinature code`);
  }
  if (secondaryCode2 && !validCodes.has(secondaryCode2)) {
    errors.push(`Secondary code 2 '${secondaryCode2}' is not a valid declinature code`);
  }
  if (secondaryCode1 && secondaryCode1 === secondaryCode2) {
    errors.push("Secondary codes must be distinct");
  }
  if (secondaryCode1 && secondaryCode1 === primaryCode) {
    errors.push("Secondary code 1 must differ from primary code");
  }
  if (secondaryCode2 && secondaryCode2 === primaryCode) {
    errors.push("Secondary code 2 must differ from primary code");
  }
  return errors;
}
