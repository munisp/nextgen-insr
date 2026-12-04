/**
 * claimRiskScorer.ts — B11: honest in-repo statistical claim-risk scorer.
 *
 * modelType: 'heuristic-v1'. This is a TRANSPARENT WEIGHTED FORMULA over
 * documented real features — it is NOT a trained ML model and is never
 * presented as one. There is no randomness anywhere in this module.
 *
 * Features (all sourced from real rows in claims / policies):
 *   amountToPremiumRatio  claims."claimedAmount" / policies."annualPremium",
 *                         normalised as min(ratio / 3, 1) — a claim at or
 *                         above 3x the annual premium is max-signal.
 *   claimantHistoryCount  number of claims by the same claimantId (including
 *                         the scored claim), normalised as min(count / 5, 1).
 *   policyAgeDays         days from policies."startDate" to the claim's
 *                         reportedDate (younger policy = riskier), normalised
 *                         as max(0, 1 - ageDays / 365); missing startDate
 *                         yields 0 (cannot establish youth).
 *   priorFraudFlag        1 if ANY claim by this claimant (including this
 *                         one) has "isFraudSuspected" = true, else 0.
 *
 * Score = Σ weight_i × feature_i, clamped to [0, 1]. Weights come from
 * system_config key 'mlScoring.claimRisk.weights' (seeded with documented
 * defaults by migration 0059); loading FAILS LOUD when the key is absent or
 * malformed — no hidden magic constants.
 *
 * Risk bands: score < 0.33 → 'low', < 0.66 → 'medium', else 'high'.
 */
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";

import { systemConfig } from "../../drizzle/schema";
import type { getDb } from "../db";

type ScoringDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const MODEL_TYPE = "heuristic-v1" as const;
export const WEIGHTS_CONFIG_KEY = "mlScoring.claimRisk.weights";

export interface ClaimRiskRawFeatures {
  /** claims."claimedAmount" / policies."annualPremium" (unbounded ratio). */
  amountToPremiumRatio: number;
  /** Claims by the same claimantId including the scored claim. */
  claimantHistoryCount: number;
  /** Days from policies."startDate" to claims."reportedDate"; null if unknown. */
  policyAgeDays: number | null;
  /** Any claim by this claimant flagged isFraudSuspected (incl. this one). */
  priorFraudFlag: boolean;
}

export type ClaimRiskWeights = {
  [K in keyof ClaimRiskRawFeatures]: number;
};

export interface ClaimRiskFeatureBreakdown {
  features: {
    amountToPremiumRatio: { raw: number; normalized: number; weight: number; contribution: number };
    claimantHistoryCount: { raw: number; normalized: number; weight: number; contribution: number };
    policyAgeDays: { raw: number | null; normalized: number; weight: number; contribution: number };
    priorFraudFlag: { raw: boolean; normalized: number; weight: number; contribution: number };
  };
  modelType: typeof MODEL_TYPE;
  formula: string;
}

export interface ClaimRiskScore {
  score: number;
  riskBand: "low" | "medium" | "high";
  modelType: typeof MODEL_TYPE;
  featureBreakdown: ClaimRiskFeatureBreakdown;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Documented normalisers (see module header). Pure — no randomness. */
export function normalizeFeatures(raw: ClaimRiskRawFeatures) {
  return {
    amountToPremiumRatio: clamp01(raw.amountToPremiumRatio / 3),
    claimantHistoryCount: clamp01(raw.claimantHistoryCount / 5),
    policyAgeDays:
      raw.policyAgeDays === null ? 0 : clamp01(1 - raw.policyAgeDays / 365),
    priorFraudFlag: raw.priorFraudFlag ? 1 : 0,
  };
}

/**
 * 2026-12-04 (W35, Premiere C3 + U4): deterministic NOTIFICATION-TIME hard
 * rules layered on the statistical score. U4's contract: deterministic rules
 * decide, models score. The W35 seeded-fraud harness (recall ≥0.8 @ ≤5% FP)
 * exposed that the weighted formula alone under-flags three documented
 * Nigerian fraud shapes — pure-amount inflation on seasoned policies,
 * young-policy staged losses with moderate amounts, and serial claimants
 * with ordinary amounts. These rules close exactly those shapes. Every rule
 * is reproducible from stored inputs (U4 acceptance).
 *
 * STRICTLY ADDITIVE: a claim the score already flagged stays flagged; rules
 * can only ADD flags, never remove one.
 */
export const NOTIFICATION_HARD_RULES = [
  {
    code: "EXTREME_INFLATION",
    description: "Claimed amount ≥ 4× annual premium — no honest claim shape sits here.",
    fires: (f: ClaimRiskRawFeatures) => f.amountToPremiumRatio >= 4,
  },
  {
    code: "YOUNG_POLICY_LOSS",
    description: "Loss reported within 30 days of policy start with amount ≥ premium.",
    fires: (f: ClaimRiskRawFeatures) =>
      f.policyAgeDays !== null && f.policyAgeDays <= 30 && f.amountToPremiumRatio >= 1,
  },
  {
    code: "SERIAL_CLAIMANT",
    description: "≥6 claims on record with a non-trivial amount ratio.",
    fires: (f: ClaimRiskRawFeatures) => f.claimantHistoryCount >= 6 && f.amountToPremiumRatio >= 0.8,
  },
  {
    code: "REOFFENDER",
    description: "Any prior claim by this claimant already flagged isFraudSuspected.",
    fires: (f: ClaimRiskRawFeatures) => f.priorFraudFlag,
  },
] as const;

/**
 * Notification-time flag decision: statistical score at/above threshold OR
 * any deterministic hard rule. Returns the firing rule codes for audit (U4:
 * every flag shows the rule that fired).
 */
export function flagAtNotification(
  raw: ClaimRiskRawFeatures,
  score: number,
  threshold: number,
): { flagged: boolean; rulesFired: string[] } {
  const rulesFired = NOTIFICATION_HARD_RULES.filter((r) => r.fires(raw)).map((r) => r.code);
  return { flagged: score >= threshold || rulesFired.length > 0, rulesFired };
}

/** Pure weighted-formula scorer. Deterministic by construction. */
export function computeClaimRiskScore(
  raw: ClaimRiskRawFeatures,
  weights: ClaimRiskWeights
): ClaimRiskScore {
  const n = normalizeFeatures(raw);
  const contributions = {
    amountToPremiumRatio: weights.amountToPremiumRatio * n.amountToPremiumRatio,
    claimantHistoryCount: weights.claimantHistoryCount * n.claimantHistoryCount,
    policyAgeDays: weights.policyAgeDays * n.policyAgeDays,
    priorFraudFlag: weights.priorFraudFlag * n.priorFraudFlag,
  };
  const score = clamp01(
    contributions.amountToPremiumRatio +
      contributions.claimantHistoryCount +
      contributions.policyAgeDays +
      contributions.priorFraudFlag
  );
  const riskBand = score < 0.33 ? "low" : score < 0.66 ? "medium" : "high";
  return {
    score,
    riskBand,
    modelType: MODEL_TYPE,
    featureBreakdown: {
      modelType: MODEL_TYPE,
      formula:
        "score = w_ratio*min(ratio/3,1) + w_history*min(count/5,1) + w_age*max(0,1-ageDays/365) + w_fraud*flag",
      features: {
        amountToPremiumRatio: {
          raw: raw.amountToPremiumRatio,
          normalized: n.amountToPremiumRatio,
          weight: weights.amountToPremiumRatio,
          contribution: contributions.amountToPremiumRatio,
        },
        claimantHistoryCount: {
          raw: raw.claimantHistoryCount,
          normalized: n.claimantHistoryCount,
          weight: weights.claimantHistoryCount,
          contribution: contributions.claimantHistoryCount,
        },
        policyAgeDays: {
          raw: raw.policyAgeDays,
          normalized: n.policyAgeDays,
          weight: weights.policyAgeDays,
          contribution: contributions.policyAgeDays,
        },
        priorFraudFlag: {
          raw: raw.priorFraudFlag,
          normalized: n.priorFraudFlag,
          weight: weights.priorFraudFlag,
          contribution: contributions.priorFraudFlag,
        },
      },
    },
  };
}

/** Validate the parsed system_config payload. Throws (fail-loud) on malformed. */
export function parseClaimRiskWeights(raw: string): ClaimRiskWeights {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `claim_risk_weights_malformed: system_config '${WEIGHTS_CONFIG_KEY}' is not valid JSON`,
    });
  }
  const w = parsed as Record<string, unknown>;
  const keys: (keyof ClaimRiskWeights)[] = [
    "amountToPremiumRatio",
    "claimantHistoryCount",
    "policyAgeDays",
    "priorFraudFlag",
  ];
  for (const k of keys) {
    if (typeof w?.[k] !== "number" || !Number.isFinite(w[k] as number) || (w[k] as number) < 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `claim_risk_weights_malformed: system_config '${WEIGHTS_CONFIG_KEY}' missing numeric non-negative '${k}'`,
      });
    }
  }
  const weights = w as unknown as ClaimRiskWeights;
  const sum = keys.reduce((acc, k) => acc + weights[k], 0);
  if (Math.abs(sum - 1) > 1e-6) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `claim_risk_weights_malformed: system_config '${WEIGHTS_CONFIG_KEY}' weights must sum to 1.0 (got ${sum})`,
    });
  }
  return weights;
}

/**
 * Load scorer weights from system_config. FAILS LOUD when unset — the
 * scorer never falls back to embedded defaults.
 */
export async function loadClaimRiskWeights(
  db: ScoringDb
): Promise<ClaimRiskWeights> {
  const [row] = await db
    .select()
    .from(systemConfig)
    .where(eq(systemConfig.key, WEIGHTS_CONFIG_KEY))
    .limit(1);
  if (!row) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `claim_risk_weights_unset: system_config '${WEIGHTS_CONFIG_KEY}' is not configured (migration 0059 seeds documented defaults)`,
    });
  }
  return parseClaimRiskWeights(row.value);
}
