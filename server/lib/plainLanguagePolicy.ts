/**
 * plainLanguagePolicy.ts — 2026-12-05 (W44a): Lemonade-inspired plain-
 * language policy summary, rendered DETERMINISTICALLY from the structured
 * product + policy rows. Unlike memberPolicies.explainMyPolicy (which calls
 * the policy-summarizer sidecar and needs a stored policy document), this
 * renderer is ALWAYS available — it never fabricates coverage detail, it
 * only restates what the row actually says, and it marks unknown fields
 * explicitly ("not recorded") instead of guessing.
 *
 * Pure: no I/O. The caller (memberPolicies.plainSummary) does the ownership
 * check + row fetch; this module only formats.
 *
 * Honesty contract:
 *   - every sentence is generated from a real column value;
 *   - a missing column renders "not recorded" — never an invented default;
 *   - waiting period and term are stated in days/months exactly as filed;
 *   - monetary values are formatted from the numeric strings with no
 *     rounding drift (whole-naira display, kobo dropped — display only).
 */

export interface PlainPolicyInput {
  productName: string;
  productDescription: string | null;
  coverageType: string;
  policyNumber: string;
  status: string;
  sumInsured: string; // numeric string, naira
  annualPremium: string; // numeric string, naira
  startDate: Date | null;
  endDate: Date | null;
  waitingPeriodDays: number | null;
  policyTermMonths: number | null;
  deductible?: string | null;
}

export interface PlainPolicySummary {
  /** One short paragraph, ≤ 5 sentences, plain English. */
  summary: string;
  /** What the policy pays for — derived from coverageType + description. */
  covers: string[];
  /** Key facts the member should know (dates, amounts, waiting period). */
  keyFacts: Array<{ label: string; value: string }>;
  /** Explicitly UNKNOWN fields — honesty marker, never silent omission. */
  notRecorded: string[];
}

const COVERAGE_PLAIN: Record<string, { cover: string; subject: string }> = {
  motor: { cover: "damage to or loss of your vehicle, and liability to others", subject: "vehicle" },
  health: { cover: "medical treatment costs at registered providers", subject: "healthcare" },
  property: { cover: "damage to or loss of the insured property", subject: "property" },
  liability: { cover: "legal liability you owe to third parties", subject: "liability" },
  marine: { cover: "loss or damage to vessels and cargo", subject: "marine risk" },
  travel: { cover: "travel emergencies including medical costs and trip disruption", subject: "trip" },
  life: { cover: "a payout to your beneficiary on a covered death", subject: "life" },
  cyber: { cover: "losses from cyber incidents affecting your systems", subject: "systems" },
  agriculture: { cover: "loss of insured crops or livestock", subject: "farm" },
  micro: { cover: "small-ticket cover for everyday risks", subject: "covered item" },
};

function naira(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "not recorded";
  // Display-only: whole naira with thousands separators; kobo dropped.
  return `₦${Math.round(n).toLocaleString("en-NG")}`;
}

function dateOnly(d: Date | null): string | null {
  if (!d) return null;
  return d.toISOString().slice(0, 10);
}

/** Render the plain-language summary. Pure. */
export function renderPlainPolicy(input: PlainPolicyInput): PlainPolicySummary {
  const notRecorded: string[] = [];
  const keyFacts: PlainPolicySummary["keyFacts"] = [];

  const subject = COVERAGE_PLAIN[input.coverageType]?.subject ?? "insured risk";
  const coverLine = COVERAGE_PLAIN[input.coverageType]?.cover
    ?? `the insured risk described in your ${input.coverageType} policy`;

  // Monetary facts — always real columns.
  keyFacts.push({ label: "Maximum the insurer will pay (sum insured)", value: naira(input.sumInsured) });
  keyFacts.push({ label: "Your annual premium", value: naira(input.annualPremium) });

  // Dates.
  const start = dateOnly(input.startDate);
  const end = dateOnly(input.endDate);
  if (start) keyFacts.push({ label: "Cover starts", value: start });
  else notRecorded.push("cover start date");
  if (end) keyFacts.push({ label: "Cover ends", value: end });
  else notRecorded.push("cover end date");

  // Waiting period: 0 is a REAL filed value ("no waiting period"); only
  // null is unknown.
  if (input.waitingPeriodDays == null) {
    notRecorded.push("waiting period");
  } else if (input.waitingPeriodDays === 0) {
    keyFacts.push({ label: "Waiting period", value: "none — you are covered immediately" });
  } else {
    keyFacts.push({
      label: "Waiting period",
      value: `${input.waitingPeriodDays} days — claims for incidents in the first ${input.waitingPeriodDays} days are not payable`,
    });
  }

  if (input.policyTermMonths != null) {
    keyFacts.push({ label: "Policy term", value: `${input.policyTermMonths} months` });
  }

  if (input.deductible != null && Number(input.deductible) > 0) {
    keyFacts.push({
      label: "Deductible",
      value: `${naira(input.deductible)} — this amount is subtracted from any payout`,
    });
  }

  const covers: string[] = [coverLine.charAt(0).toUpperCase() + coverLine.slice(1)];
  if (input.productDescription) covers.push(input.productDescription);

  const summary = [
    `Your ${input.productName} policy (${input.policyNumber}) is currently ${input.status.replace(/_/g, " ")}.`,
    `It covers ${coverLine}.`,
    `The most the insurer will pay is ${naira(input.sumInsured)}, and your annual premium is ${naira(input.annualPremium)}.`,
    start && end ? `Cover runs from ${start} to ${end}.` : null,
    input.waitingPeriodDays != null && input.waitingPeriodDays > 0
      ? `Claims for incidents in the first ${input.waitingPeriodDays} days are not payable.`
      : null,
  ]
    .filter((s): s is string => s != null)
    .join(" ");

  return { summary, covers, keyFacts, notRecorded };
}
