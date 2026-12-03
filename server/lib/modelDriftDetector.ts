/**
 * modelDriftDetector.ts — 2026-12-03 (W32 P2 #16)
 *
 * Daily drift detection over registered models (act_model_registry):
 *
 *   1. PSI (Population Stability Index) — compares the production feature
 *      distribution (recent fraud_assessments.score buckets) between a
 *      baseline window and the current window. PSI > 0.25 → drift alert.
 *   2. Performance decay — actual loss ratio (settled claims cost / earned
 *      premium) vs the expected value stored in the latest
 *      model_performance_snapshots row; actual > 1.2 × expected for the two
 *      most recent monthly snapshots → performance_decay alert (auto-REFER:
 *      the model keeps serving but the alert is raised for human review).
 *   3. Fairness — a fairness drift_type alert with severity 'critical'
 *      triggers the automatic rollback path: model status → 'retired' and
 *      the prior approved version (same modelType) is reactivated in the
 *      same transaction. Rollback is fail-closed: if no prior approved
 *      version exists the model is still retired and serving code's
 *      status='approved' check fails loud (PRECONDITION_FAILED upstream).
 *
 * Every alert is a REAL model_drift_alerts row; nothing is computed in
 * memory and discarded.
 */
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";

import {
  actModelRegistry,
  claims,
  fraudAssessments,
  policies,
} from "../../drizzle/schema";
import {
  modelDriftAlerts,
  modelPerformanceSnapshots,
} from "../../drizzle/schema.enhancements";
import { enqueueOutboxEventBestEffort } from "./outboxEmit";
import type { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const PSI_DRIFT_THRESHOLD = 0.25;
export const PERF_DECAY_RATIO = 1.2;

/** Compute PSI between two binned distributions (10 equal-width buckets). */
export function computePsi(baseline: number[], current: number[]): number {
  const BUCKETS = 10;
  const counts = (xs: number[]) => {
    const c = new Array<number>(BUCKETS).fill(0);
    for (const x of xs) {
      const i = Math.min(BUCKETS - 1, Math.max(0, Math.floor(x * BUCKETS)));
      c[i]++;
    }
    return c;
  };
  const b = counts(baseline);
  const c = counts(current);
  const bN = baseline.length;
  const cN = current.length;
  if (bN === 0 || cN === 0) return 0;
  let psi = 0;
  for (let i = 0; i < BUCKETS; i++) {
    // Standard 0.01% floor to avoid log(0)/division by zero.
    const bp = Math.max(b[i] / bN, 0.0001);
    const cp = Math.max(c[i] / cN, 0.0001);
    psi += (cp - bp) * Math.log(cp / bp);
  }
  return psi;
}

export interface DriftCheckResult {
  modelRegistryId: number;
  modelType: string;
  psi: number;
  psiAlertRaised: boolean;
  performanceDecayAlertRaised: boolean;
  checkedAt: string;
}

/** PSI check for one model over the fraud-score feature distribution. */
async function checkModelPsi(
  db: Db,
  model: { id: number; modelType: string },
  now: Date,
): Promise<{ psi: number; alertRaised: boolean }> {
  const baselineStart = new Date(now.getTime() - 60 * 86_400_000);
  const baselineEnd = new Date(now.getTime() - 30 * 86_400_000);

  const fetchScores = async (from: Date, to: Date | null): Promise<number[]> => {
    const conds = [gte(fraudAssessments.createdAt, from)];
    if (to) conds.push(lt(fraudAssessments.createdAt, to));
    const rows = await db
      .select({ score: fraudAssessments.score })
      .from(fraudAssessments)
      .where(and(...conds));
    return rows.map(r => Number(r.score)).filter(Number.isFinite);
  };

  const baseline = await fetchScores(baselineStart, baselineEnd);
  const current = await fetchScores(baselineEnd, null);
  if (baseline.length < 50 || current.length < 50) {
    return { psi: 0, alertRaised: false }; // insufficient data — no honest PSI
  }
  const psi = computePsi(baseline, current);

  // Persist the snapshot regardless (the time series IS the audit trail).
  await db.insert(modelPerformanceSnapshots).values({
    modelRegistryId: model.id,
    periodStart: baselineEnd,
    periodEnd: now,
    metricName: "psi",
    actualValue: psi.toFixed(6),
    expectedValue: PSI_DRIFT_THRESHOLD.toFixed(6),
    sampleSize: current.length,
  });
  await db.update(actModelRegistry)
    .set({ psiScore: psi.toFixed(6), updatedAt: now })
    .where(eq(actModelRegistry.id, model.id));

  if (psi <= PSI_DRIFT_THRESHOLD) return { psi, alertRaised: false };

  await db.insert(modelDriftAlerts).values({
    modelRegistryId: model.id,
    driftType: "psi",
    severity: psi > 0.5 ? "critical" : "warning",
    metricValue: psi.toFixed(6),
    threshold: PSI_DRIFT_THRESHOLD.toFixed(6),
    status: "open",
    details: { baselineN: baseline.length, currentN: current.length, windowDays: 30 },
  });
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(model.id),
    aggregateType: "act_model_registry",
    eventType: "model.drift_alert",
    topic: "model.drift_alert",
    payload: { modelRegistryId: model.id, modelType: model.modelType, driftType: "psi", psi },
  });
  return { psi, alertRaised: true };
}

/** Performance-decay check: last two monthly loss-ratio snapshots vs expected. */
async function checkPerformanceDecay(
  db: Db,
  model: { id: number; modelType: string },
): Promise<boolean> {
  const snaps = await db
    .select()
    .from(modelPerformanceSnapshots)
    .where(and(
      eq(modelPerformanceSnapshots.modelRegistryId, model.id),
      eq(modelPerformanceSnapshots.metricName, "loss_ratio"),
    ))
    .orderBy(desc(modelPerformanceSnapshots.periodEnd))
    .limit(2);
  if (snaps.length < 2) return false; // need 2 consecutive months — no honest verdict
  const decaying = snaps.every(s => {
    const actual = Number(s.actualValue);
    const expected = s.expectedValue == null ? null : Number(s.expectedValue);
    return expected != null && expected > 0 && actual > PERF_DECAY_RATIO * expected;
  });
  if (!decaying) return false;

  const existing = await db
    .select({ id: modelDriftAlerts.id })
    .from(modelDriftAlerts)
    .where(and(
      eq(modelDriftAlerts.modelRegistryId, model.id),
      eq(modelDriftAlerts.driftType, "performance_decay"),
      eq(modelDriftAlerts.status, "open"),
    ))
    .limit(1);
  if (existing.length > 0) return true; // already alerted — don't spam rows

  await db.insert(modelDriftAlerts).values({
    modelRegistryId: model.id,
    driftType: "performance_decay",
    severity: "warning",
    metricValue: snaps[0].actualValue,
    threshold: snaps[0].expectedValue ?? "0",
    status: "open",
    details: {
      rule: `actual > ${PERF_DECAY_RATIO} x expected for 2 consecutive monthly snapshots`,
      periods: snaps.map(s => ({ end: s.periodEnd, actual: s.actualValue, expected: s.expectedValue })),
    },
  });
  await enqueueOutboxEventBestEffort(db, {
    aggregateId: String(model.id),
    aggregateType: "act_model_registry",
    eventType: "model.drift_alert",
    topic: "model.drift_alert",
    payload: { modelRegistryId: model.id, modelType: model.modelType, driftType: "performance_decay" },
  });
  return true;
}

/**
 * Automatic rollback for fairness violations: retire the current model and
 * reactivate the most recent prior approved version of the same modelType,
 * atomically. Fail-closed when no prior approved version exists.
 */
export async function rollbackModelForFairness(
  db: Db,
  modelRegistryId: number,
  details: Record<string, unknown>,
): Promise<{ rolledBack: boolean; fallbackModelId: number | null }> {
  return db.transaction(async (tx) => {
    const [model] = await tx.select().from(actModelRegistry)
      .where(eq(actModelRegistry.id, modelRegistryId)).limit(1);
    if (!model) throw new Error(`rollback_model_missing: act_model_registry ${modelRegistryId}`);

    const [fallback] = await tx.select().from(actModelRegistry)
      .where(and(
        eq(actModelRegistry.modelType, model.modelType),
        eq(actModelRegistry.status, "retired"),
        lt(actModelRegistry.id, model.id),
        sql`${actModelRegistry.approvedBy} IS NOT NULL`,
      ))
      .orderBy(desc(actModelRegistry.id))
      .limit(1);

    await tx.update(actModelRegistry)
      .set({ status: "retired", updatedAt: new Date() })
      .where(eq(actModelRegistry.id, model.id));

    let fallbackModelId: number | null = null;
    if (fallback) {
      await tx.update(actModelRegistry)
        .set({ status: "approved", updatedAt: new Date() })
        .where(eq(actModelRegistry.id, fallback.id));
      fallbackModelId = fallback.id;
    }

    await tx.insert(modelDriftAlerts).values({
      modelRegistryId: model.id,
      driftType: "fairness",
      severity: "critical",
      metricValue: "0",
      threshold: "0",
      status: "auto_rolled_back",
      details: { ...details, fallbackModelId },
      resolvedAt: new Date(),
    });
    return { rolledBack: true, fallbackModelId };
  });
}

/**
 * Daily sweep: PSI + performance decay for every non-retired registered model.
 * Returns one result per model (the Temporal J-workflow persists/reports it).
 */
export async function runDailyDriftCheck(db: Db): Promise<DriftCheckResult[]> {
  const models = await db
    .select({ id: actModelRegistry.id, modelType: actModelRegistry.modelType })
    .from(actModelRegistry)
    .where(inArray(actModelRegistry.status, ["approved", "validated", "candidate"]));

  const now = new Date();
  const results: DriftCheckResult[] = [];
  for (const model of models) {
    const { psi, alertRaised } = await checkModelPsi(db, model, now);
    const decayAlert = await checkPerformanceDecay(db, model);
    results.push({
      modelRegistryId: model.id,
      modelType: model.modelType,
      psi,
      psiAlertRaised: alertRaised,
      performanceDecayAlertRaised: decayAlert,
      checkedAt: now.toISOString(),
    });
  }
  return results;
}

/**
 * Monthly loss-ratio snapshot builder (actual settled cost / earned premium
 * in the window). Written as model_performance_snapshots rows so the decay
 * check has real expected-vs-actual pairs to compare.
 */
export async function snapshotMonthlyLossRatio(
  db: Db,
  modelRegistryId: number,
  periodStart: Date,
  periodEnd: Date,
  expectedLossRatio: number,
): Promise<{ actual: number; sampleSize: number }> {
  const settled = await db
    .select({ total: sql<string>`COALESCE(SUM(${claims.approvedAmount}::numeric), 0)`, n: sql<string>`COUNT(*)` })
    .from(claims)
    .where(and(
      inArray(claims.status, ["paid", "approved", "partially_approved"]),
      gte(claims.updatedAt, periodStart),
      lt(claims.updatedAt, periodEnd),
    ));
  const earned = await db
    .select({ total: sql<string>`COALESCE(SUM(${policies.annualPremium}::numeric), 0)` })
    .from(policies)
    .where(and(
      eq(policies.status, "active"),
      gte(policies.startDate, periodStart),
      lt(policies.startDate, periodEnd),
    ));
  const premium = Number(earned[0]?.total ?? 0);
  const sampleSize = Number(settled[0]?.n ?? 0);
  if (premium <= 0 || sampleSize === 0) {
    throw new Error(
      `loss_ratio_uncomputable: premium=${premium} settledClaims=${sampleSize} in window — no honest ratio`,
    );
  }
  const actual = Number(settled[0].total) / premium;
  await db.insert(modelPerformanceSnapshots).values({
    modelRegistryId,
    periodStart,
    periodEnd,
    metricName: "loss_ratio",
    actualValue: actual.toFixed(6),
    expectedValue: expectedLossRatio.toFixed(6),
    sampleSize,
  });
  return { actual, sampleSize };
}
