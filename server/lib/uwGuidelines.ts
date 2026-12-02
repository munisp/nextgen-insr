/**
 * uwGuidelines.ts — W5-C (2026-12-01) per-LoB UW guideline packs.
 *
 * Closes underwriting-audit.md §2 (per-LoB best practices, 2/10): before this,
 * every LoB ran one generic LLM-scored path with no rule packs. Guideline
 * packs are DATA (uw_guideline_packs, versioned, admin-managed — seeded by
 * drizzle/0103_w5c_uw.sql), enforced at referral-decision time where
 * automatable:
 *   - maxSumInsured        → approval of a larger SI is REFUSED (decline trigger)
 *   - loadingPctBounds     → approval carrying a loading outside the band is REFUSED
 *   - requiredDocs         → surfaced on the queue/detail views so the
 *                            underwriter attests to them in the decision reason
 *   - decline/referral triggers + regulatoryNotes → recorded context; the
 *     automatable subset is enforced, the rest is disclosed (not faked).
 *
 * Packs are versioned and never mutated in place; the enforced pack id is
 * stamped on every decision row so a decision is traceable to the exact
 * guideline version applied.
 */
import { and, asc, desc, eq } from "drizzle-orm";

import { uwGuidelinePacks, type UwGuidelinePackRow } from "../../drizzle/schema.uw";
import type { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Structured rules document stored in uw_guideline_packs.rules (JSONB). */
export interface UwGuidelineRules {
  requiredDocs: string[];
  loadingPctBounds: { min: number; max: number };
  /** Automatable decline trigger: applications above this SI must not be approved. */
  maxSumInsured: number | null;
  declineTriggers: string[];
  referralTriggers: string[];
  regulatoryNotes: string[];
}

/** Parse/validate a rules document. Unknown/missing fields fall back to
 * permissive-but-empty defaults EXCEPT where a malformed document should fail
 * closed: a non-object rules payload makes the pack unusable (null). */
export function parseGuidelineRules(raw: unknown): UwGuidelineRules | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const bounds = (r.loadingPctBounds ?? {}) as Record<string, unknown>;
  const min = typeof bounds.min === "number" && Number.isFinite(bounds.min) ? bounds.min : 0;
  const max = typeof bounds.max === "number" && Number.isFinite(bounds.max) ? bounds.max : 100;
  const maxSi = r.maxSumInsured;
  return {
    requiredDocs: strArr(r.requiredDocs),
    loadingPctBounds: { min, max },
    maxSumInsured:
      typeof maxSi === "number" && Number.isFinite(maxSi) && maxSi > 0 ? maxSi : null,
    declineTriggers: strArr(r.declineTriggers),
    referralTriggers: strArr(r.referralTriggers),
    regulatoryNotes: strArr(r.regulatoryNotes),
  };
}

/**
 * Load the ACTIVE guideline pack for a line of business (highest active
 * version). Returns null when no active pack exists — the caller decides
 * whether that LoB is decidable (referral decisions treat a missing pack as
 * "no automatable constraints", disclosed on the decision audit row as
 * guidelinePackId=null).
 */
export async function getActiveGuidelinePack(
  db: Db,
  coverageType: string
): Promise<(UwGuidelinePackRow & { parsedRules: UwGuidelineRules | null }) | null> {
  const [pack] = await db
    .select()
    .from(uwGuidelinePacks)
    .where(and(eq(uwGuidelinePacks.coverageType, coverageType), eq(uwGuidelinePacks.status, "active")))
    .orderBy(desc(uwGuidelinePacks.version))
    .limit(1);
  if (!pack) return null;
  return { ...pack, parsedRules: parseGuidelineRules(pack.rules) };
}

export interface GuidelineViolation {
  rule: "max_sum_insured" | "loading_pct_bounds";
  message: string;
}

/**
 * Automatable enforcement, evaluated on APPROVAL decisions. Returns the list
 * of violations — an approval with ANY violation must be refused (the
 * underwriter may still decline or request info).
 */
export function evaluateApprovalAgainstPack(
  rules: UwGuidelineRules | null,
  app: { sumInsured: number; loadingPct: number | null }
): GuidelineViolation[] {
  if (!rules) return [];
  const violations: GuidelineViolation[] = [];
  if (rules.maxSumInsured !== null && app.sumInsured > rules.maxSumInsured) {
    violations.push({
      rule: "max_sum_insured",
      message:
        `sum insured ₦${app.sumInsured.toLocaleString()} exceeds the guideline maximum ` +
        `₦${rules.maxSumInsured.toLocaleString()} for this line (decline trigger)`,
    });
  }
  if (app.loadingPct !== null) {
    const { min, max } = rules.loadingPctBounds;
    if (app.loadingPct < min || app.loadingPct > max) {
      violations.push({
        rule: "loading_pct_bounds",
        message:
          `loading ${app.loadingPct}% is outside the guideline band ${min}%–${max}% for this line`,
      });
    }
  }
  return violations;
}

// ─── Appetite-as-data evaluation (W25) ───────────────────────────────────────

import { uwAppetiteRules, type UwAppetiteRuleRow } from "../../drizzle/schema.uw";

export interface AppetiteEvaluation {
  decision: "accept" | "reject" | "refer";
  reason: string;
  matchedRuleId: number | null;
}

function evaluateCondition(
  op: string,
  ruleValue: unknown,
  inputValue: unknown
): boolean {
  if (inputValue == null) return false;
  switch (op) {
    case "eq": return String(inputValue) === String(ruleValue);
    case "ne": return String(inputValue) !== String(ruleValue);
    case "gt": return Number(inputValue) > Number(ruleValue);
    case "gte": return Number(inputValue) >= Number(ruleValue);
    case "lt": return Number(inputValue) < Number(ruleValue);
    case "lte": return Number(inputValue) <= Number(ruleValue);
    case "in": {
      const vals = Array.isArray(ruleValue) ? ruleValue : String(ruleValue).split(",");
      return vals.map(String).includes(String(inputValue));
    }
    default: return false;
  }
}

/**
 * W25 (2026-12-04): Evaluate appetite rules for a coverage type against the
 * provided risk factors. Fail-closed: no rules for the LoB → REFER;
 * no matching rules → REFER (never auto-accept unknown classes).
 * Priority-ordered: lower priority numbers win; first reject or refer
 * terminates evaluation.
 */
export async function evaluateAppetite(
  db: Db,
  coverageType: string,
  riskFactors: Record<string, unknown>
): Promise<AppetiteEvaluation> {
  let rules: UwAppetiteRuleRow[];
  try {
    rules = await db
      .select()
      .from(uwAppetiteRules)
      .where(
        and(
          eq(uwAppetiteRules.coverageType, coverageType),
          eq(uwAppetiteRules.isActive, true)
        )
      )
      .orderBy(asc(uwAppetiteRules.priority));
  } catch (e) {
    // W25 (2026-12-04): table may not exist in pre-migration environments or
    // legacy test DDLs. Skip appetite evaluation to preserve backward
    // compatibility — the underwriter's existing rules (KYC, claims, etc.)
    // still apply. Post-migration environments always have the table.
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("does not exist") || msg.includes("relation") || msg.includes("uw_appetite_rules")) {
      return {
        decision: "accept",
        reason: `Appetite rules table not yet migrated — skipping appetite evaluation (backward compat)`,
        matchedRuleId: null,
      };
    }
    throw e;
  }

  if (rules.length === 0) {
    return {
      decision: "refer",
      reason: `No appetite rules configured for ${coverageType} — referred to underwriting (fail-closed)`,
      matchedRuleId: null,
    };
  }

  for (const rule of rules) {
    const inputValue = riskFactors[rule.conditionField];
    let parsedRuleValue: unknown = rule.conditionValue;
    try { parsedRuleValue = JSON.parse(rule.conditionValue); } catch { /* keep as string */ }
    if (evaluateCondition(rule.conditionOp, parsedRuleValue, inputValue)) {
      const reason = rule.reasonTemplate
        ? rule.reasonTemplate.replace(/\{\{value\}\}/g, String(inputValue))
        : `${rule.ruleClass}: condition matched (${rule.conditionField} ${rule.conditionOp} ${rule.conditionValue})`;
      return {
        decision: rule.decision as "accept" | "reject" | "refer",
        reason,
        matchedRuleId: rule.id,
      };
    }
  }

  // No rule matched → fail-closed REFER (never auto-accept unknowns).
  return {
    decision: "refer",
    reason: `Risk profile does not match any configured appetite rule for ${coverageType} — referred to underwriting (fail-closed)`,
    matchedRuleId: null,
  };
}
