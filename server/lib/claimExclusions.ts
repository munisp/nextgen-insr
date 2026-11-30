/**
 * claimExclusions.ts — 2026-12-01 (W5-B item 6): per-product claim
 * exclusions framework.
 *
 * Exclusions were previously WRITTEN at underwriting
 * (underwriting_assessments.exclusions, jsonb string[]) but NEVER read
 * anywhere in the claims path — an excluded loss could be adjudicated and
 * paid. This framework adds:
 *
 *   1. claim_exclusions table (migration 0102) — data-driven, admin-managed
 *      per-product rules (product_id NULL = platform-wide).
 *   2. Policy-level underwriting exclusions (existing jsonb column) read at
 *      the same checkpoint.
 *   3. Enforcement at adjudication (insuranceWorkflows.adjudicateClaim): an
 *      APPROVAL matching any active exclusion is refused
 *      (PRECONDITION_FAILED); rejections are always allowed.
 *
 * Matching (documented, predictable): both sides are normalized
 * (lowercase, trim, whitespace → '_'); a rule matches the claim's claimType
 * on exact equality, or prefix-match when the code ends in '*'.
 *
 * FAIL-CLOSED UNKNOWN: any failure to load the rules (table missing, DB
 * error) propagates and BLOCKS the approval — an adjudicator never
 * approves with the exclusion state unknown. An empty rule SET is a known
 * state and allows the claim.
 */
import { sql } from "drizzle-orm";

import type { getDb } from "../db";

type ExclusionsDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface ClaimExclusionRule {
  id: number | null;
  source: "claim_exclusions" | "underwriting_assessment";
  exclusionCode: string;
  description: string | null;
}

/** Documented normalization (see header). Pure. */
export function normalizeExclusionCode(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "_");
}

/** Pure matcher: exact, or prefix when the code ends in '*'. */
export function exclusionMatches(claimType: string, exclusionCode: string): boolean {
  const ct = normalizeExclusionCode(claimType);
  let code = normalizeExclusionCode(exclusionCode);
  if (!ct || !code) return false;
  if (code.endsWith("*")) {
    code = code.slice(0, -1);
    return code.length > 0 && ct.startsWith(code);
  }
  return ct === code;
}

/**
 * Load the active exclusion rules applicable to a claim: product rows +
 * platform-wide rows from claim_exclusions, plus the latest underwriting
 * assessment's exclusions for the policy. Query failures THROW (fail-closed).
 */
export async function loadApplicableExclusions(
  db: ExclusionsDb,
  input: { productId: number | null; policyId: number },
): Promise<ClaimExclusionRule[]> {
  const rules: ClaimExclusionRule[] = [];

  const rows = await db.execute(sql`
    SELECT id, exclusion_code, description
    FROM claim_exclusions
    WHERE is_active = true
      AND (product_id IS NULL OR product_id = ${input.productId ?? -1})
  `);
  for (const r of rows.rows as Record<string, unknown>[]) {
    rules.push({
      id: Number(r.id),
      source: "claim_exclusions",
      exclusionCode: String(r.exclusion_code),
      description: r.description == null ? null : String(r.description),
    });
  }

  // Policy-level UW exclusions (written at underwriting, finally READ).
  const uw = await db.execute(sql`
    SELECT exclusions
    FROM underwriting_assessments
    WHERE "policyId" = ${input.policyId} AND exclusions IS NOT NULL
    ORDER BY id DESC
    LIMIT 1
  `);
  const uwRow = (uw.rows as Record<string, unknown>[])[0];
  if (uwRow?.exclusions) {
    const list = Array.isArray(uwRow.exclusions)
      ? (uwRow.exclusions as unknown[])
      : [];
    for (const e of list) {
      if (typeof e === "string" && e.trim()) {
        rules.push({
          id: null,
          source: "underwriting_assessment",
          exclusionCode: e,
          description: null,
        });
      }
    }
  }

  return rules;
}

export interface ClaimExclusionCheck {
  excluded: boolean;
  matched: ClaimExclusionRule | null;
}

/**
 * Is this claim excluded? First matching rule wins (rules are evaluated in
 * load order: product/platform table, then policy UW exclusions).
 */
export async function checkClaimExclusions(
  db: ExclusionsDb,
  input: { productId: number | null; policyId: number; claimType: string },
): Promise<ClaimExclusionCheck> {
  const rules = await loadApplicableExclusions(db, {
    productId: input.productId,
    policyId: input.policyId,
  });
  for (const rule of rules) {
    if (exclusionMatches(input.claimType, rule.exclusionCode)) {
      return { excluded: true, matched: rule };
    }
  }
  return { excluded: false, matched: null };
}
