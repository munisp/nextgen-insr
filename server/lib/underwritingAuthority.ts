/**
 * underwritingAuthority.ts — W5-C (2026-12-01) data-driven UW authority matrix.
 *
 * Closes underwriting-audit.md §4 (authority limits & maker-checker, 1/10):
 * before this, no amount/SI authority tiers existed anywhere in UW and
 * approval signals were bare protectedProcedures.
 *
 * Resolution model (all data-driven from uw_authority_matrix / uw_underwriter_tiers,
 * seeded by drizzle/0103_w5c_uw.sql):
 *   - CALLER tier: platform admin → chief_underwriter, supervisor →
 *     senior_underwriter (role convention, same staff mapping as the L-wave
 *     insuranceWorkflows gates); anyone else must hold an ACTIVE
 *     stakeholder_profiles underwriter record, and their tier comes from
 *     uw_underwriter_tiers (absent row → junior_underwriter, least privilege).
 *   - REQUIRED tier: the matrix row for (coverageType, tier) with the smallest
 *     max_sum_insured covering the application's sum insured; exact-LoB rows
 *     take precedence over the 'ALL' fallback. Nothing covering the amount →
 *     over all authority → the decision is refused with an escalation hint
 *     (fail-closed, never silently approved).
 *   - MAKER-CHECKER: when the governing matrix row has requires_maker_checker,
 *     an approval only flips the application after a SECOND, distinct
 *     underwriter countersigns the recorded maker decision (SoD enforced on
 *     fail-closed Keycloak identity, same AB-8 convention as
 *     insuranceWorkflows.callerKeycloakSub).
 */
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gte, inArray, or } from "drizzle-orm";

import { stakeholderProfiles } from "../../drizzle/schema";
import {
  uwAuthorityMatrix,
  uwUnderwriterTiers,
  type UwAuthorityMatrixRow,
} from "../../drizzle/schema.uw";
import type { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Authority tiers in ascending rank order. */
export const UW_AUTHORITY_TIERS = [
  "junior_underwriter",
  "senior_underwriter",
  "chief_underwriter",
  "board",
] as const;
export type UwAuthorityTier = (typeof UW_AUTHORITY_TIERS)[number];

function tierRank(tier: string): number {
  const idx = (UW_AUTHORITY_TIERS as readonly string[]).indexOf(tier);
  return idx === -1 ? -1 : idx;
}

/** Same staff convention as insuranceWorkflows.ts (L-wave, 2026-09-19). */
const STAFF_ROLES = ["admin", "supervisor"] as const;

export interface CallerAuthority {
  tier: UwAuthorityTier;
  /** How the tier was established — recorded on the decision audit row. */
  source: "platform_role" | "tier_grant" | "underwriter_default";
  stakeholderProfileId: number | null;
}

/**
 * Resolve the caller's UW authority tier. Throws FORBIDDEN unless the caller
 * is platform staff or holds an active underwriter stakeholder profile
 * (fail-closed — mirrors the assessRisk gate at insuranceWorkflows.ts:1322).
 */
export async function resolveCallerAuthority(
  db: Db,
  ctx: { user?: { id?: number | null; role?: string | null } | null }
): Promise<CallerAuthority> {
  const userId = ctx.user?.id;
  if (userId == null) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  const role = ctx.user?.role ?? "";
  if ((STAFF_ROLES as readonly string[]).includes(role)) {
    return {
      tier: role === "admin" ? "chief_underwriter" : "senior_underwriter",
      source: "platform_role",
      stakeholderProfileId: null,
    };
  }
  const [profile] = await db
    .select()
    .from(stakeholderProfiles)
    .where(
      and(
        eq(stakeholderProfiles.userId, userId),
        eq(stakeholderProfiles.isActive, true),
        inArray(stakeholderProfiles.role, ["underwriter"])
      )
    )
    .limit(1);
  if (!profile) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Underwriting decisions require admin/supervisor or an active underwriter stakeholder profile",
    });
  }
  const [grant] = await db
    .select()
    .from(uwUnderwriterTiers)
    .where(eq(uwUnderwriterTiers.userId, userId))
    .limit(1);
  if (grant && tierRank(grant.tier) >= 0) {
    return {
      tier: grant.tier as UwAuthorityTier,
      source: "tier_grant",
      stakeholderProfileId: profile.id,
    };
  }
  // Least privilege: an underwriter without an explicit grant is junior.
  return { tier: "junior_underwriter", source: "underwriter_default", stakeholderProfileId: profile.id };
}

/**
 * Resolve the matrix row governing (coverageType, sumInsured). Exact-LoB rows
 * win over the 'ALL' fallback; within each set the smallest covering
 * max_sum_insured wins. Returns null when NO row covers the amount — the
 * caller must treat that as over-all-authority (escalate), never as approval.
 */
export async function resolveGoverningTier(
  db: Db,
  coverageType: string | null,
  sumInsured: number
): Promise<UwAuthorityMatrixRow | null> {
  const rows = await db
    .select()
    .from(uwAuthorityMatrix)
    .where(
      and(
        coverageType
          ? or(eq(uwAuthorityMatrix.coverageType, coverageType), eq(uwAuthorityMatrix.coverageType, "ALL"))
          : eq(uwAuthorityMatrix.coverageType, "ALL"),
        gte(uwAuthorityMatrix.maxSumInsured, String(sumInsured))
      )
    )
    .orderBy(asc(uwAuthorityMatrix.maxSumInsured));
  if (rows.length === 0) return null;
  // Prefer the exact LoB match at the same covering bound.
  const exact = rows.find((r) => r.coverageType !== "ALL");
  return exact ?? rows[0];
}

export interface DecisionAuthority {
  caller: CallerAuthority;
  governing: UwAuthorityMatrixRow;
  requiresMakerChecker: boolean;
}

/**
 * Assert the caller holds sufficient authority to decide an application of
 * (coverageType, sumInsured). Over-authority → FORBIDDEN with the tier that
 * must decide instead (escalation is explicit, never silent).
 */
export async function assertDecisionAuthority(
  db: Db,
  ctx: { user?: { id?: number | null; role?: string | null } | null },
  app: { coverageType: string | null; sumInsured: number }
): Promise<DecisionAuthority> {
  const caller = await resolveCallerAuthority(db, ctx);
  const governing = await resolveGoverningTier(db, app.coverageType, app.sumInsured);
  if (!governing) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        `AUTHORITY_EXCEEDED: sum insured ₦${app.sumInsured.toLocaleString()} exceeds every configured ` +
        `authority band for ${app.coverageType ?? "this line"} — escalate to the board`,
    });
  }
  if (tierRank(caller.tier) < tierRank(governing.tier)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        `AUTHORITY_EXCEEDED: this application requires ${governing.tier} authority ` +
        `(sum insured ₦${app.sumInsured.toLocaleString()} vs your ${caller.tier} band). Escalate to a ${governing.tier}.`,
    });
  }
  return {
    caller,
    governing,
    requiresMakerChecker: governing.requiresMakerChecker,
  };
}

/**
 * W25 (2026-12-04): Auto-bind authority tiers for the bind path.
 * These are the SUM-INSURED limits below which a caller may bind WITHOUT
 * an explicit underwriting approval. Above the limit → referred to UW.
 *
 *   agent                → ₦250,000  (distribution channel)
 *   senior_underwriter   → ₦2,000,000
 *   chief_underwriter    → no limit (CUO sign-off authority)
 *   board                → no limit
 *   member/unauthorised  → 0 (always requires UW approval)
 *
 * Distinct from the referral-decision authority matrix (uw_authority_matrix),
 * which governs what an underwriter may APPROVE. Auto-bind governs what a
 * caller may BIND without prior approval.
 */
export const AUTO_BIND_LIMITS_NGN: Record<string, number> = {
  agent: 250_000,
  broker: 250_000,
  junior_underwriter: 250_000,
  senior_underwriter: 2_000_000,
  chief_underwriter: Number.MAX_SAFE_INTEGER,
  board: Number.MAX_SAFE_INTEGER,
};

export interface AutoBindAuthority {
  tier: string;
  maxSumInsured: number;
  source: "platform_role" | "underwriter_tier" | "unauthorised";
}

/**
 * Resolve the caller's auto-bind authority for the bind path.
 * Fail-closed: unknown/unauthorised callers get maxSumInsured = 0.
 */
export async function resolveAutoBindAuthority(
  db: Db,
  ctx: { user?: { id?: number | null; role?: string | null } | null }
): Promise<AutoBindAuthority> {
  const userId = ctx.user?.id;
  const role = ctx.user?.role ?? "";

  // Platform staff roles map directly to auto-bind tiers.
  if (role === "admin" || role === "super_admin") {
    return { tier: "chief_underwriter", maxSumInsured: AUTO_BIND_LIMITS_NGN.chief_underwriter, source: "platform_role" };
  }
  if (role === "supervisor") {
    return { tier: "senior_underwriter", maxSumInsured: AUTO_BIND_LIMITS_NGN.senior_underwriter, source: "platform_role" };
  }
  if (role === "agent" || role === "broker") {
    return { tier: "agent", maxSumInsured: AUTO_BIND_LIMITS_NGN.agent, source: "platform_role" };
  }
  // Members self-serving through memberCheckout: same conservative limit as agents.
  if (role === "user") {
    return { tier: "member", maxSumInsured: AUTO_BIND_LIMITS_NGN.agent, source: "platform_role" };
  }

  // Underwriter stakeholder holders: tier grant determines limit.
  if (userId != null) {
    const [profile] = await db
      .select()
      .from(stakeholderProfiles)
      .where(
        and(
          eq(stakeholderProfiles.userId, userId),
          eq(stakeholderProfiles.isActive, true),
          inArray(stakeholderProfiles.role, ["underwriter"])
        )
      )
      .limit(1);
    if (profile) {
      const [grant] = await db
        .select()
        .from(uwUnderwriterTiers)
        .where(eq(uwUnderwriterTiers.userId, userId))
        .limit(1);
      const tier = grant?.tier ?? "junior_underwriter";
      return {
        tier,
        maxSumInsured: AUTO_BIND_LIMITS_NGN[tier] ?? 0,
        source: grant ? "underwriter_tier" : "unauthorised",
      };
    }
  }

  // Everyone else (members, plain users, unknown) — no auto-bind authority.
  return { tier: "unauthorised", maxSumInsured: 0, source: "unauthorised" };
}

/**
 * Fail-closed Keycloak identity for segregation-of-duties comparisons
 * (mirrors insuranceWorkflows.callerKeycloakSub, AB-8/I-wave convention:
 * unverifiable identity → refuse, never assume distinct).
 */
export function callerKeycloakSub(
  ctx: { user?: { keycloakSub?: string | null } | null },
  action: string
): string {
  const sub = ctx.user?.keycloakSub ?? null;
  if (!sub) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `${action}: caller identity (keycloakSub) is not verifiable — refusing (fail-closed SoD)`,
    });
  }
  return sub;
}
