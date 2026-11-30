/**
 * moneyKobo.ts — exact NGN↔kobo money conversion (2026-11-30, W3-A,
 * bizrules-audit remediation).
 *
 * The repo's money convention: PostgreSQL numeric(18,2) NGN strings, TB
 * integer kobo. Existing call sites convert with `Math.round(naira * 100)`
 * — a FLOAT operation that loses exact kobo for large amounts
 * (e.g. 99999999999.99 * 100 is not representable). All W3-A money math
 * (pro-rata refunds, deductibles, clawback quantum, endorsement deltas)
 * goes through these helpers: parse the decimal STRING exactly, do integer
 * (BigInt) math, fail closed on anything outside numeric(18,2).
 */

/** Parse a numeric(18,2) value to exact integer kobo. Throws (fail-closed)
 *  on malformed input, >2 decimal places, or unsafe-integer magnitudes. */
export function nairaToKobo(value: string | number | null | undefined): number {
  if (value === null || value === undefined) {
    throw new Error("nairaToKobo: null/undefined amount (fail-closed)");
  }
  const s = (typeof value === "number" ? value.toFixed(2) : String(value)).trim();
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const parts = body.split(".");
  if (parts.length > 2 || !/^\d+$/.test(parts[0] || "0")) {
    throw new Error(`nairaToKobo: malformed amount '${s}' (fail-closed)`);
  }
  const frac = parts[1] ?? "";
  if (frac.length > 2) {
    throw new Error(`nairaToKobo: '${s}' has >2 decimal places — outside numeric(18,2)`);
  }
  const kobo = BigInt(parts[0] || "0") * 100n + BigInt((frac + "00").slice(0, 2));
  const out = Number((neg ? -1n : 1n) * kobo);
  if (!Number.isSafeInteger(out)) {
    throw new Error(`nairaToKobo: '${s}' exceeds safe integer kobo (fail-closed)`);
  }
  return out;
}

/** Integer kobo → numeric(18,2)-compatible NGN string ("12345" → "123.45"). */
export function koboToNaira(kobo: number): string {
  if (!Number.isSafeInteger(kobo)) {
    throw new Error(`koboToNaira: non-integer/unsafe kobo ${kobo} (fail-closed)`);
  }
  const neg = kobo < 0;
  const abs = Math.abs(kobo);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** Exact pro-rata share: floor(amountKobo × numerator / denominator).
 *  Integer math, deterministic rounding DOWN (insurer never over-refunds);
 *  throws on non-positive denominator (fail-closed). */
export function proRataKobo(amountKobo: number, numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(amountKobo) || !Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    throw new Error("proRataKobo: non-integer input (fail-closed)");
  }
  if (denominator <= 0) {
    throw new Error(`proRataKobo: denominator ${denominator} <= 0 (fail-closed)`);
  }
  return Number((BigInt(amountKobo) * BigInt(numerator)) / BigInt(denominator));
}

/** Whole days between two dates (UTC calendar-independent, floor). */
export function wholeDaysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}
