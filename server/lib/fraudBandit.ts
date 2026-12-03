/**
 * fraudBandit.ts — 2026-12-03 (W32 P1 #8, J23)
 *
 * OFFLINE evaluation of candidate fraud block thresholds against the logged
 * bandit data (fraud.decision_logged events → fraud_assessments ledger +
 * claim outcomes). This is counterfactual policy evaluation, NEVER online
 * exploration:
 *
 *   - Candidate thresholds are evaluated with Inverse Propensity Scoring
 *     (IPS) over the historical decisions the champion threshold actually
 *     took. A candidate is only scored on the subset of history where the
 *     logging policy's decision is informative (claims that were allowed —
 *     blocked claims have no observed outcome; they contribute to the
 *     false-negative bound via the confirmed-fraud ledger only).
 *   - The action space is HARD-BOUNDED to [MIN_THRESHOLD, MAX_THRESHOLD] —
 *     a candidate outside the bound is rejected before evaluation.
 *   - Output is a recommendation report row (JSON) for human review. NOTHING
 *     here writes system_config or changes the serving threshold — promotion
 *     goes through the governance lifecycle (candidate → validated →
 *     approved) with actuary sign-off, per the W32 design §3.3.
 *
 * Reward model (honest, data-derived):
 *   allowed & later confirmed fraud (claims.isFraudSuspected=true / rejected
 *   for fraud)   → reward -1  (leakage)
 *   allowed & settled clean                       → reward +1
 *   allowed & still open (no outcome yet)         → excluded from IPS
 *     (unobserved reward is never imputed)
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";

import { claims, fraudAssessments, systemConfig } from "../../drizzle/schema";
import type { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Hard action-space bounds (design §3.3 / risk register). */
export const MIN_THRESHOLD = 0.5;
export const MAX_THRESHOLD = 0.95;

export interface BanditEvaluation {
  candidateThreshold: number;
  /** IPS estimate of expected reward per decision, in [-1, 1]. */
  ipsReward: number;
  /** Effective sample size after propensity weighting. */
  effectiveSampleSize: number;
  /** Raw counts for the human reviewer. */
  counts: {
    evaluated: number;
    wouldBlock: number;
    wouldAllow: number;
    leakageEvents: number;
    cleanSettlements: number;
  };
  evaluatedAt: string;
}

export interface BanditReport {
  championThreshold: number;
  championReward: number;
  candidates: BanditEvaluation[];
  bestCandidate: BanditEvaluation | null;
  /** True only when the best candidate beats the champion on IPS reward. */
  recommendPromotion: boolean;
  windowDays: number;
  generatedAt: string;
}

interface LoggedDecision {
  claimId: number;
  score: number;
  /** Outcome: true fraud confirmed, false clean settle, null unobserved. */
  fraudConfirmed: boolean | null;
}

/**
 * Load the logged bandit data: one row per gate evaluation (fraud_assessments
 * is the append-only ledger written by claimFraudGate / mlScoringService),
 * joined to the claim's final fraud outcome. Latest assessment per claim.
 */
async function loadLoggedDecisions(db: Db, windowDays: number): Promise<LoggedDecision[]> {
  const since = new Date(Date.now() - windowDays * 86_400_000);
  const rows = await db
    .select({
      claimId: fraudAssessments.claimId,
      score: fraudAssessments.score,
      isFraudSuspected: claims.isFraudSuspected,
      status: claims.status,
    })
    .from(fraudAssessments)
    .innerJoin(claims, eq(claims.id, fraudAssessments.claimId))
    .where(gte(fraudAssessments.createdAt, since))
    .orderBy(desc(fraudAssessments.id));

  const latestByClaim = new Map<number, LoggedDecision>();
  for (const r of rows) {
    if (latestByClaim.has(r.claimId)) continue; // first row = latest (ordered desc)
    const fraudConfirmed =
      r.isFraudSuspected === true ? true
      : (r.status === "paid" || r.status === "approved" || r.status === "partially_approved") ? false
      : null; // open/rejected-non-fraud → unobserved reward
    latestByClaim.set(r.claimId, {
      claimId: r.claimId,
      score: Number(r.score),
      fraudConfirmed,
    });
  }
  return [...latestByClaim.values()];
}

/** Propensity of the logging (champion) policy allowing a claim. */
function loggingPropensity(score: number, championThreshold: number): number {
  // Deterministic logging policy: allow iff score < championThreshold.
  // IPS requires propensity in (0,1]; the deterministic policy gives 1 on
  // the allowed support and 0 elsewhere — evaluation is restricted to the
  // allowed support (standard IPS support restriction, documented above).
  return score < championThreshold ? 1 : 0;
}

/** Evaluate one candidate threshold on the logged data (support-restricted IPS). */
export function evaluateCandidateThreshold(
  decisions: LoggedDecision[],
  candidateThreshold: number,
  championThreshold: number,
): BanditEvaluation {
  if (!(candidateThreshold >= MIN_THRESHOLD && candidateThreshold <= MAX_THRESHOLD)) {
    throw new Error(
      `candidate_threshold_out_of_bounds: ${candidateThreshold} outside [${MIN_THRESHOLD}, ${MAX_THRESHOLD}]`,
    );
  }
  let weightSum = 0;
  let rewardSum = 0;
  let evaluated = 0;
  let wouldBlock = 0;
  let wouldAllow = 0;
  let leakage = 0;
  let clean = 0;

  for (const d of decisions) {
    const prop = loggingPropensity(d.score, championThreshold);
    if (prop === 0) continue; // outside logging support
    if (d.fraudConfirmed === null) continue; // unobserved reward — never imputed
    evaluated++;
    // Candidate action: block iff score >= candidateThreshold.
    const candidateBlocks = d.score >= candidateThreshold;
    if (candidateBlocks) wouldBlock++; else wouldAllow++;
    // Importance weight: candidate action probability under itself is 1 on
    // its own support; when the candidate would BLOCK, the observed reward
    // under the logging policy (allow) is off-support → weight 0.
    const w = candidateBlocks ? 0 : 1 / prop;
    const reward = d.fraudConfirmed ? -1 : 1;
    if (d.fraudConfirmed) leakage++; else clean++;
    weightSum += w;
    rewardSum += w * reward;
  }

  return {
    candidateThreshold,
    ipsReward: weightSum > 0 ? rewardSum / Math.max(1, evaluated) : 0,
    effectiveSampleSize: weightSum,
    counts: { evaluated, wouldBlock, wouldAllow, leakageEvents: leakage, cleanSettlements: clean },
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * Run the weekly offline evaluation: champion vs. a candidate grid.
 * Reads the live champion threshold from system_config (fail-loud when
 * unset — the same key the settlement gate reads).
 */
export async function runOfflineBanditEvaluation(
  db: Db,
  opts: { windowDays?: number; candidates?: number[] } = {},
): Promise<BanditReport> {
  const windowDays = opts.windowDays ?? 90;
  const candidates = opts.candidates ?? [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95];

  const [cfg] = await db
    .select()
    .from(systemConfig)
    .where(eq(systemConfig.key, "claims.fraud.settleBlockThreshold"))
    .limit(1);
  if (!cfg) {
    throw new Error("bandit_champion_threshold_unset: system_config 'claims.fraud.settleBlockThreshold' missing");
  }
  const championThreshold = Number(cfg.value);
  if (!Number.isFinite(championThreshold) || championThreshold <= 0 || championThreshold > 1) {
    throw new Error(`bandit_champion_threshold_malformed: '${cfg.value}'`);
  }

  const decisions = await loadLoggedDecisions(db, windowDays);
  const evals = candidates.map(c => evaluateCandidateThreshold(decisions, c, championThreshold));
  const championEval = evaluateCandidateThreshold(decisions, championThreshold, championThreshold);

  const best = evals
    .filter(e => e.counts.evaluated >= 100) // statistical floor before any recommendation
    .sort((a, b) => b.ipsReward - a.ipsReward)[0] ?? null;

  return {
    championThreshold,
    championReward: championEval.ipsReward,
    candidates: evals,
    bestCandidate: best,
    recommendPromotion: best != null && best.ipsReward > championEval.ipsReward,
    windowDays,
    generatedAt: new Date().toISOString(),
  };
}
