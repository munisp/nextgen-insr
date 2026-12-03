/**
 * feedbackEvents.ts — 2026-12-03 (W32 continuous-improvement layer, P0 #1)
 *
 * Typed emitters for the eight feedback outbox topics that close the
 * platform's learning loops. Every decision point (claim adjudication, fraud
 * gate, STP routing, pricing bind, UW appetite, LLM advice, churn scoring,
 * CV damage scoring) emits one of these events so the lakehouse ETL can land
 * them in Bronze and build the Gold model-ready datasets.
 *
 * Delivery contract: BEST-EFFORT outbox insert (enqueueOutboxEventBestEffort)
 * — a feedback event must never block or roll back the business transaction
 * that produced it. The outbox relay publishes to Kafka/Fluvio; the lakehouse
 * ETL consumes from there. Events are append-only and idempotent downstream
 * (aggregateId + eventType + emitted correlation id).
 */
import { enqueueOutboxEventBestEffort } from "./outboxEmit";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

type Schema = Record<string, unknown>;
type DbOrTx = Pick<NodePgDatabase<Schema>, "insert">;

export const FEEDBACK_TOPICS = {
  claimOutcomeRecorded: "claim.outcome_recorded",
  fraudDecisionLogged: "fraud.decision_logged",
  stpRouteTaken: "stp.route_taken",
  pricingQuoteBound: "pricing.quote_bound",
  uwAppetiteDecision: "uw.appetite_decision",
  llmAdviceGiven: "llm.advice_given",
  churnPredictionScored: "churn.prediction_scored",
  cvDamageScored: "cv.damage_scored",
} as const;

/** Final adjudication outcome — emitted by the staff/journey adjudication path. */
export async function emitClaimOutcomeRecorded(
  db: DbOrTx,
  p: {
    claimId: number;
    finalStatus: string;
    approvedAmount: number | null;
    fraudConfirmed: boolean;
    settledAt: Date | null;
    adjudicatorId: number | null;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.claimId),
    aggregateType: "claim",
    eventType: FEEDBACK_TOPICS.claimOutcomeRecorded,
    topic: FEEDBACK_TOPICS.claimOutcomeRecorded,
    payload: {
      claimId: p.claimId,
      finalStatus: p.finalStatus,
      approvedAmount: p.approvedAmount,
      fraudConfirmed: p.fraudConfirmed,
      settledAt: p.settledAt ? p.settledAt.toISOString() : null,
      adjudicatorId: p.adjudicatorId,
    },
    correlationId: p.correlationId,
  });
}

/** Every fraud-gate evaluation — the bandit log for the J23 offline evaluator. */
export async function emitFraudDecisionLogged(
  db: DbOrTx,
  p: {
    claimId: number;
    score: number;
    threshold: number | null;
    decision: "allowed" | "blocked";
    modelVersion: string;
    features: Record<string, unknown>;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.claimId),
    aggregateType: "claim",
    eventType: FEEDBACK_TOPICS.fraudDecisionLogged,
    topic: FEEDBACK_TOPICS.fraudDecisionLogged,
    payload: {
      claimId: p.claimId,
      score: p.score,
      threshold: p.threshold,
      decision: p.decision,
      modelVersion: p.modelVersion,
      features: p.features,
    },
    correlationId: p.correlationId,
  });
}

/** STP routing decision — feeds the J24 STP rule-performance analytics. */
export async function emitStpRouteTaken(
  db: DbOrTx,
  p: {
    claimId: number;
    route: "auto" | "staff_queue";
    tierConfigId: number | null;
    fraudScore: number | null;
    claimedAmount: number;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.claimId),
    aggregateType: "claim",
    eventType: FEEDBACK_TOPICS.stpRouteTaken,
    topic: FEEDBACK_TOPICS.stpRouteTaken,
    payload: {
      claimId: p.claimId,
      route: p.route,
      tierConfigId: p.tierConfigId,
      fraudScore: p.fraudScore,
      claimedAmount: p.claimedAmount,
    },
    correlationId: p.correlationId,
  });
}

/** Quote bound to a policy — the pricing adequacy loop's exposure record. */
export async function emitPricingQuoteBound(
  db: DbOrTx,
  p: {
    quoteId: number;
    tableId: number | null;
    factorsApplied: unknown[];
    finalPremium: number;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.quoteId),
    aggregateType: "policy_quote",
    eventType: FEEDBACK_TOPICS.pricingQuoteBound,
    topic: FEEDBACK_TOPICS.pricingQuoteBound,
    payload: {
      quoteId: p.quoteId,
      tableId: p.tableId,
      factorsApplied: p.factorsApplied,
      finalPremium: p.finalPremium,
      actualLossRatio: null, // joined later when claims develop
    },
    correlationId: p.correlationId,
  });
}

/** UW appetite rule hit — feeds the J25 appetite-rule analytics. */
export async function emitUwAppetiteDecision(
  db: DbOrTx,
  p: {
    applicationId: number;
    ruleId: number | null;
    decision: string;
    sumInsured: number;
    coverageType: string;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.applicationId),
    aggregateType: "underwriting_application",
    eventType: FEEDBACK_TOPICS.uwAppetiteDecision,
    topic: FEEDBACK_TOPICS.uwAppetiteDecision,
    payload: {
      applicationId: p.applicationId,
      ruleId: p.ruleId,
      decision: p.decision,
      sumInsured: p.sumInsured,
      coverageType: p.coverageType,
    },
    correlationId: p.correlationId,
  });
}

/** LLM advice delivered — joined with llm_feedback thumbs by the J27 loop. */
export async function emitLlmAdviceGiven(
  db: DbOrTx,
  p: {
    sessionId: string;
    promptType: string;
    responseHash: string;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: p.sessionId,
    aggregateType: "llm_session",
    eventType: FEEDBACK_TOPICS.llmAdviceGiven,
    topic: FEEDBACK_TOPICS.llmAdviceGiven,
    payload: {
      sessionId: p.sessionId,
      promptType: p.promptType,
      responseHash: p.responseHash,
    },
    correlationId: p.correlationId,
  });
}

/** Churn score produced — joined with renewal outcome by the J26 loop. */
export async function emitChurnPredictionScored(
  db: DbOrTx,
  p: {
    policyId: number;
    churnProb: number;
    riskLevel: string;
    actionTaken: string | null;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.policyId),
    aggregateType: "policy",
    eventType: FEEDBACK_TOPICS.churnPredictionScored,
    topic: FEEDBACK_TOPICS.churnPredictionScored,
    payload: {
      policyId: p.policyId,
      churnProb: p.churnProb,
      riskLevel: p.riskLevel,
      actionTaken: p.actionTaken,
      renewed: null, // joined later at renewal
    },
    correlationId: p.correlationId,
  });
}

/** CV damage assessment — low-confidence rows are sampled by J28 for labels. */
export async function emitCvDamageScored(
  db: DbOrTx,
  p: {
    claimId: number;
    imageUrl: string;
    damageType: string;
    confidence: number;
    estimatedCost: number | null;
    correlationId?: string;
  },
): Promise<void> {
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(p.claimId),
    aggregateType: "claim",
    eventType: FEEDBACK_TOPICS.cvDamageScored,
    topic: FEEDBACK_TOPICS.cvDamageScored,
    payload: {
      claimId: p.claimId,
      imageUrl: p.imageUrl,
      damageType: p.damageType,
      confidence: p.confidence,
      estimatedCost: p.estimatedCost,
    },
    correlationId: p.correlationId,
  });
}
