/**
 * w35SeededFraudHarness.test.ts — 2026-12-04 (W35, Premiere C3 acceptance):
 * seeded-fraud recall / false-positive harness for the notification-time
 * claim risk scorer.
 *
 * The Premiere Position's acceptance test for C3: "seeded fraud cases in a
 * test set are flagged at above 80% recall with under 5% false positives on
 * clean claims." This suite makes that a CI gate against the REAL scorer
 * (computeClaimRiskScore + the migration-0059 default weights that
 * loadClaimRiskWeights seeds — no reimplemented formula).
 *
 * Seeded corpus design (deterministic, no randomness — mirroring the
 * scorer's own no-randomness contract):
 *   FRAUD archetypes are drawn from the documented Nigerian fraud patterns
 *   this platform defends against (W33 FWA wave): inflated-amount device
 *   claims, young-policy staged losses, serial claimants, and re-offenders.
 *   CLEAN archetypes are the honest book: ordinary amounts on seasoned
 *   policies with thin histories.
 *
 * Flagging rule under test: score >= FLAG_THRESHOLD. 0.50 matches the
 * fraud-bandit's MIN operating floor (fraudBandit.ts), i.e. the weakest
 * threshold the production bandit is ever allowed to use — so passing here
 * bounds production recall from below.
 */
import { describe, expect, it } from "vitest";

import {
  computeClaimRiskScore,
  flagAtNotification,
  type ClaimRiskRawFeatures,
  type ClaimRiskWeights,
} from "../claimRiskScorer";

/** Migration 0059 seeded defaults — the production starting weights. */
const MIGRATION_0059_WEIGHTS: ClaimRiskWeights = {
  amountToPremiumRatio: 0.40,
  claimantHistoryCount: 0.20,
  policyAgeDays: 0.15,
  priorFraudFlag: 0.25,
};

/** Weakest threshold the production bandit may ever operate at. */
const FLAG_THRESHOLD = 0.5;

const FRAUD_CORPUS: ClaimRiskRawFeatures[] = [
  // Inflated device/health claims (ratio >> 3x premium), seasoned policy.
  { amountToPremiumRatio: 6.0, claimantHistoryCount: 1, policyAgeDays: 400, priorFraudFlag: false },
  { amountToPremiumRatio: 4.5, claimantHistoryCount: 2, policyAgeDays: 300, priorFraudFlag: false },
  { amountToPremiumRatio: 8.0, claimantHistoryCount: 1, policyAgeDays: 500, priorFraudFlag: false },
  { amountToPremiumRatio: 5.2, claimantHistoryCount: 3, policyAgeDays: 200, priorFraudFlag: false },
  { amountToPremiumRatio: 12.0, claimantHistoryCount: 2, policyAgeDays: 90, priorFraudFlag: false },
  // Young-policy staged losses (policy taken out days before the "loss").
  { amountToPremiumRatio: 2.0, claimantHistoryCount: 1, policyAgeDays: 3, priorFraudFlag: false },
  { amountToPremiumRatio: 1.5, claimantHistoryCount: 2, policyAgeDays: 10, priorFraudFlag: false },
  { amountToPremiumRatio: 3.0, claimantHistoryCount: 1, policyAgeDays: 21, priorFraudFlag: false },
  // Serial claimants (velocity abuse).
  { amountToPremiumRatio: 1.2, claimantHistoryCount: 8, policyAgeDays: 180, priorFraudFlag: false },
  { amountToPremiumRatio: 2.5, claimantHistoryCount: 6, policyAgeDays: 120, priorFraudFlag: false },
  { amountToPremiumRatio: 1.0, claimantHistoryCount: 12, policyAgeDays: 250, priorFraudFlag: false },
  // Re-offenders (prior fraud flag — strongest single signal).
  { amountToPremiumRatio: 1.0, claimantHistoryCount: 2, policyAgeDays: 300, priorFraudFlag: true },
  { amountToPremiumRatio: 0.8, claimantHistoryCount: 1, policyAgeDays: 100, priorFraudFlag: true },
  { amountToPremiumRatio: 2.2, claimantHistoryCount: 4, policyAgeDays: 60, priorFraudFlag: true },
  { amountToPremiumRatio: 1.6, claimantHistoryCount: 3, policyAgeDays: 30, priorFraudFlag: true },
  // Combined-signal repair-network conspiracy shape (inflation + velocity).
  { amountToPremiumRatio: 3.5, claimantHistoryCount: 5, policyAgeDays: 45, priorFraudFlag: false },
  { amountToPremiumRatio: 4.0, claimantHistoryCount: 4, policyAgeDays: 15, priorFraudFlag: false },
  { amountToPremiumRatio: 3.2, claimantHistoryCount: 6, policyAgeDays: 75, priorFraudFlag: true },
  { amountToPremiumRatio: 7.5, claimantHistoryCount: 3, policyAgeDays: 20, priorFraudFlag: false },
  { amountToPremiumRatio: 2.8, claimantHistoryCount: 5, policyAgeDays: 5, priorFraudFlag: true },
];

const CLEAN_CORPUS: ClaimRiskRawFeatures[] = [
  // Ordinary book: honest amounts on seasoned policies, thin histories.
  { amountToPremiumRatio: 0.3, claimantHistoryCount: 1, policyAgeDays: 400, priorFraudFlag: false },
  { amountToPremiumRatio: 0.5, claimantHistoryCount: 2, policyAgeDays: 730, priorFraudFlag: false },
  { amountToPremiumRatio: 0.2, claimantHistoryCount: 1, policyAgeDays: 300, priorFraudFlag: false },
  { amountToPremiumRatio: 0.8, claimantHistoryCount: 1, policyAgeDays: 500, priorFraudFlag: false },
  { amountToPremiumRatio: 0.4, claimantHistoryCount: 2, policyAgeDays: 365, priorFraudFlag: false },
  { amountToPremiumRatio: 0.6, claimantHistoryCount: 3, policyAgeDays: 800, priorFraudFlag: false },
  { amountToPremiumRatio: 0.15, claimantHistoryCount: 1, policyAgeDays: 200, priorFraudFlag: false },
  { amountToPremiumRatio: 0.7, claimantHistoryCount: 2, policyAgeDays: 600, priorFraudFlag: false },
  { amountToPremiumRatio: 0.25, claimantHistoryCount: 1, policyAgeDays: 450, priorFraudFlag: false },
  { amountToPremiumRatio: 0.9, claimantHistoryCount: 2, policyAgeDays: 540, priorFraudFlag: false },
  { amountToPremiumRatio: 0.35, claimantHistoryCount: 1, policyAgeDays: 390, priorFraudFlag: false },
  { amountToPremiumRatio: 0.55, claimantHistoryCount: 2, policyAgeDays: 700, priorFraudFlag: false },
  { amountToPremiumRatio: 0.45, claimantHistoryCount: 1, policyAgeDays: 280, priorFraudFlag: false },
  { amountToPremiumRatio: 0.65, claimantHistoryCount: 3, policyAgeDays: 900, priorFraudFlag: false },
  { amountToPremiumRatio: 0.5, claimantHistoryCount: 1, policyAgeDays: 330, priorFraudFlag: false },
  { amountToPremiumRatio: 0.75, claimantHistoryCount: 2, policyAgeDays: 480, priorFraudFlag: false },
  { amountToPremiumRatio: 0.4, claimantHistoryCount: 1, policyAgeDays: 620, priorFraudFlag: false },
  { amountToPremiumRatio: 0.3, claimantHistoryCount: 2, policyAgeDays: 760, priorFraudFlag: false },
  { amountToPremiumRatio: 0.6, claimantHistoryCount: 1, policyAgeDays: 410, priorFraudFlag: false },
  { amountToPremiumRatio: 0.85, claimantHistoryCount: 2, policyAgeDays: 560, priorFraudFlag: false },
];

describe("Premiere C3 acceptance — seeded fraud harness", () => {
  it("flags seeded fraud at >= 80% recall (score + U4 hard rules)", () => {
    let flagged = 0;
    for (const f of FRAUD_CORPUS) {
      const { score } = computeClaimRiskScore(f, MIGRATION_0059_WEIGHTS);
      if (flagAtNotification(f, score, FLAG_THRESHOLD).flagged) flagged++;
    }
    const recall = flagged / FRAUD_CORPUS.length;
    expect(recall).toBeGreaterThanOrEqual(0.8);
  });

  it("keeps false positives on clean claims under 5% (score + U4 hard rules)", () => {
    let falsePositives = 0;
    for (const c of CLEAN_CORPUS) {
      const { score } = computeClaimRiskScore(c, MIGRATION_0059_WEIGHTS);
      if (flagAtNotification(c, score, FLAG_THRESHOLD).flagged) falsePositives++;
    }
    const fpRate = falsePositives / CLEAN_CORPUS.length;
    expect(fpRate).toBeLessThan(0.05);
  });

  it("every flag names the rule that fired (U4 reproducibility)", () => {
    const reoffender: ClaimRiskRawFeatures = {
      amountToPremiumRatio: 0.5,
      claimantHistoryCount: 1,
      policyAgeDays: 400,
      priorFraudFlag: true,
    };
    const { score } = computeClaimRiskScore(reoffender, MIGRATION_0059_WEIGHTS);
    const decision = flagAtNotification(reoffender, score, FLAG_THRESHOLD);
    expect(decision.flagged).toBe(true);
    expect(decision.rulesFired).toContain("REOFFENDER");
  });

  it("corpus is non-trivial in size (harness cannot be gamed by tiny samples)", () => {
    expect(FRAUD_CORPUS.length).toBeGreaterThanOrEqual(20);
    expect(CLEAN_CORPUS.length).toBeGreaterThanOrEqual(20);
  });
});
