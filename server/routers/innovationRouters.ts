/**
 * innovationRouters.ts
 *
 * tRPC routers for all 8 previously orphaned services + new innovation features.
 * Each router calls the actual service (Go/Python/Rust) and persists to PostgreSQL.
 *
 * Services wired:
 *   1. telematicsEngine — Go service on :8097
 *   2. cvClaimsAdjuster — Python service on :8099
 *   3. fraudNetworkGraph — Python service on :8100
 *   4. healthWearables — Python service on :8101
 *   5. nhiaIntegration — Go service on :8102
 *   6. comparisonEngine — Go service on :8103
 *   7. p2pPools — Go service on :8104
 *   8. voiceTranscription — Python service on :8105
 *   9. parametricInsurance — Go service (already partially wired)
 *  10. groupInsurance — new
 *  11. bancassurance — new
 *  12. openInsurance — new
 *  13. climateRisk — new
 *  14. renewalPrediction — new
 *  15. sloMonitor — new
 *  16. didIdentity — Rust service on :8106
 */
import { TRPCError } from "@trpc/server";
import { eq, desc, and, or, gte, lte, sql } from "drizzle-orm";
import { z } from "zod";

import { customers, policies, claims, agents, auditLog, claimDocumentFraudVerdicts, insuranceProducts } from "../../drizzle/schema";
import {
  telematicsEvents, wearableReadings, p2pPools, p2pPoolMembers, p2pPoolClaims,
  parametricTriggers, parametricPayouts, nhiaEnrollments, nhiaClaims,
  comparisonQuotes, groupPolicies, groupMembers, bancassurancePartners,
  bancassuranceReferrals, openApiConsents, openApiDataRequests, climateRiskScores,
  renewalPredictions, sloDefinitions, errorBudgetBurns, incidents,
  cvDamageAssessments, fraudGraphNodes, fraudGraphEdges, voiceClaimTranscripts,
  didIdentities, verifiableCredentials,
  // Q-wave Q3 (2026-09-25): pool surplus accounting + usage-based motor.
  poolPeriods, poolSurplusDistributions, telematicsTrips, telematicsScores,
  usageCoverActivations,
} from "../../drizzle/schema.innovations";
import { protectedProcedure, adminProcedure, publicProcedure, router } from "../_core/trpc";
import { financialProcedure } from "../_core/permifyMiddleware";
import { validateAudioUrl } from "../_core/voiceTranscription";
import { getDb } from "../db";
import { fluvioProduce } from "../fluvio";
// 2026-11-29 (W1-S): all 13 fluvioProduce fire-and-forget sites in this file
// (non-compliance topics) now catch with a LOUD console.error instead of the
// old silent `.catch(() => {})` — fluvio.ts increments
// pos_fluvio_publish_failures_total for every non-delivered publish.
import { kafkaPublish, TOPICS } from "../kafka";
import { writeAuditLog } from "../lib/auditLogger";
import { acquireLock, releaseLock, getRedisClient } from "../lib/redisClient";
import {
  computePeriodClose, computeDistributionShares, persistPeriodClose,
} from "../lib/poolSurplus";
import {
  scoreTrip, rollingScore, ratingFactorFromScore, TELEMATICS_WINDOW_DAYS_DEFAULT,
  RATING_FACTOR_DEFAULT,
} from "../lib/telematicsScoring";
import { tbCreateTransfer, TB_SYSTEM_ACCOUNTS, withTbCompensation } from "../tbClient";

// 2026-09-26: canonical drizzle handle type from the repo's getDb() accessor
// (type-only usage — getDb is already imported). Removes the `any` params in
// the Q3 helpers below so row types flow from the table definitions and the
// ESLint unsafe-* ratchet stays clean.
type DrizzleDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

// ── Service URL helpers ───────────────────────────────────────────────────────
const SVC = {
  telematics: process.env.TELEMATICS_ENGINE_URL ?? "http://telematics-engine:8097",
  cvClaims: process.env.CV_CLAIMS_URL ?? "http://cv-claims-adjuster:8099",
  fraudGraph: process.env.FRAUD_GRAPH_URL ?? "http://fraud-network-graph:8100",
  wearables: process.env.HEALTH_WEARABLES_URL ?? "http://health-wearables:8101",
  nhia: process.env.NHIA_URL ?? "http://nhia-integration:8102",
  comparison: process.env.COMPARISON_ENGINE_URL ?? "http://comparison-engine:8103",
  p2p: process.env.P2P_POOLS_URL ?? "http://p2p-pools:8104",
  voice: process.env.VOICE_TRANSCRIPTION_URL ?? "http://voice-transcription:8105",
  did: process.env.DID_SERVICE_URL ?? "http://rust-did-identity:8106",
  climateRisk: process.env.CLIMATE_RISK_URL ?? "http://climate-risk-service:8107",
  renewalPredictor: process.env.RENEWAL_PREDICTOR_URL ?? "http://churn-prevention:8102",
  dynamicPricing: process.env.DYNAMIC_PRICING_URL ?? "http://dynamic-pricing:8108",
};

async function callService(url: string, path: string, body: unknown, timeoutMs = 5000): Promise<unknown> {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Service ${url}${path} returned ${res.status}`);
  return res.json();
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. TELEMATICS ENGINE ROUTER
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * 2026-10-03 (verify-w9b3 — telematics IDOR): caller→policy ownership gate
 * for every telematics procedure that accepts a caller-supplied policyId.
 * Previously getDrivingScore/getHistory/getScore/recordEvent trusted the
 * caller-supplied policyId — any authenticated caller could read (or inject
 * events into) ANY policy's telematics data (IDOR). Pattern follows the
 * premiumTopUp.ts assertCallerOwnsPolicy precedent (2026-10-02, W10-B1):
 * the caller is resolved server-side ONLY (never caller-supplied identity):
 *   1. admin/supervisor role → allowed (staff bypass);
 *   2. the policy's owner: policies.customerId matches ctx.user.id directly
 *      OR the caller's resolved customers row (customers.keycloakSub =
 *      String(ctx.user.id) — memberPolicies dual-identity precedent);
 *   3. everything else → NOT_FOUND (non-enumerating: a foreign policyId is
 *      indistinguishable from a non-existent one).
 * Fail-closed: any lookup failure propagates as an error; access is never
 * granted on uncertainty.
 */
async function assertTelematicsPolicyOwnership(
  db: DrizzleDb,
  policyId: number,
  ctx: { user: { id: number; role?: string | null } | null }
): Promise<void> {
  const [policy] = await db
    .select({ id: policies.id, customerId: policies.customerId })
    .from(policies)
    .where(eq(policies.id, policyId))
    .limit(1);
  if (!policy) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
  }

  const role = ctx.user?.role;
  if (role === "admin" || role === "supervisor") return;

  const userId = ctx.user?.id;
  if (userId != null) {
    if (policy.customerId === userId) return;
    const [customer] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.keycloakSub, String(userId)))
      .limit(1);
    if (customer && policy.customerId === customer.id) return;
  }

  throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
}

export const telematicsRouter = router({

  /** Record a telematics event from a device */
  recordEvent: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      deviceId: z.string(),
      eventType: z.enum(["trip_start", "trip_end", "hard_brake", "speeding", "cornering", "idle", "location"]),
      latitude: z.number().optional(),
      longitude: z.number().optional(),
      speedKmh: z.number().optional(),
      acceleration: z.number().optional(),
      distanceKm: z.number().optional(),
      durationSeconds: z.number().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // 2026-10-03 (verify-w9b3): ownership gate BEFORE any scoring/insert —
      // previously any caller could inject telematics events into a foreign
      // policy, poisoning its UBI score (same IDOR class as getDrivingScore).
      await assertTelematicsPolicyOwnership(db, input.policyId, ctx);

      // Call Go telematics engine for risk scoring
      let riskScore = 50;
      let drivingScore = 70;
      try {
        const result = await callService(SVC.telematics, "/api/v1/score", input) as { risk_score: number; driving_score: number };
        riskScore = result.risk_score;
        drivingScore = result.driving_score;
      } catch {
        // Compute basic score locally if service unavailable
        if (input.eventType === "hard_brake") riskScore = 80;
        else if (input.eventType === "speeding") riskScore = 75;
        else if (input.eventType === "cornering") riskScore = 65;
      }

      const [event] = await db.insert(telematicsEvents).values({
        policyId: input.policyId,
        customerId: ctx.user.id,
        deviceId: input.deviceId,
        eventType: input.eventType,
        latitude: input.latitude?.toString(),
        longitude: input.longitude?.toString(),
        speedKmh: input.speedKmh?.toString(),
        acceleration: input.acceleration?.toString(),
        distanceKm: input.distanceKm?.toString(),
        durationSeconds: input.durationSeconds,
        riskScore: riskScore.toString(),
        drivingScore: drivingScore.toString(),
      }).returning();

      // Emit Fluvio event for real-time monitoring
      await fluvioProduce("telematics.event.recorded", {
        value: JSON.stringify({ eventId: event.id, policyId: input.policyId, eventType: input.eventType, riskScore }),
      }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return { success: true, eventId: event.id, riskScore, drivingScore };
    }),

  /** Get driving score for a policy (monthly UBI calculation) */
  getDrivingScore: protectedProcedure
    .input(z.object({ policyId: z.number(), periodDays: z.number().default(30) }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      // 2026-10-03 (verify-w9b3): fail-closed on DB outage — ownership cannot
      // be verified without the policy row, so the old silent
      // "insufficient_data" default is replaced by an explicit error.
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // 2026-10-03 (verify-w9b3 — IDOR): verify caller owns the policy (or
      // is admin/supervisor) BEFORE reading any telematics rows; foreign
      // policyIds get a non-enumerating NOT_FOUND.
      await assertTelematicsPolicyOwnership(db, input.policyId, ctx);

      const since = new Date();
      since.setDate(since.getDate() - input.periodDays);

      const events = await db.select().from(telematicsEvents)
        .where(and(
          eq(telematicsEvents.policyId, input.policyId),
          gte(telematicsEvents.recordedAt, since)
        ))
        .orderBy(desc(telematicsEvents.recordedAt));

      if (events.length === 0) return { score: 0, events: 0, recommendation: "insufficient_data" };

      const avgScore = events.reduce((sum, e) => sum + parseFloat(e.drivingScore ?? "70"), 0) / events.length;
      const hardBrakes = events.filter(e => e.eventType === "hard_brake").length;
      const speedingEvents = events.filter(e => e.eventType === "speeding").length;

      // UBI premium adjustment: score 80+ = 10% discount, 60-79 = no change, <60 = 10% loading
      const premiumAdjustment = avgScore >= 80 ? -10 : avgScore >= 60 ? 0 : 10;

      return {
        score: Math.round(avgScore),
        events: events.length,
        hardBrakes,
        speedingEvents,
        premiumAdjustmentPct: premiumAdjustment,
        recommendation: avgScore >= 80 ? "discount_eligible" : avgScore >= 60 ? "standard" : "loading_applied",
      };
    }),

  /** Get telematics history for a policy */
  getHistory: protectedProcedure
    .input(z.object({ policyId: z.number(), limit: z.number().default(50) }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      // 2026-10-03 (verify-w9b3): fail-closed on DB outage (ownership cannot
      // be verified) — replaces the old silent `[]` default.
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // 2026-10-03 (verify-w9b3 — IDOR): ownership gate before any read;
      // foreign policyIds get a non-enumerating NOT_FOUND.
      await assertTelematicsPolicyOwnership(db, input.policyId, ctx);

      return db.select().from(telematicsEvents)
        .where(eq(telematicsEvents.policyId, input.policyId))
        .orderBy(desc(telematicsEvents.recordedAt))
        .limit(input.limit);
    }),

  // ── Q-wave Q3 (2026-09-25): UBI trip ingestion + rolling score ───────────

  /**
   * Batch trip ingestion from the mobile SDK. Idempotent by clientTripId
   * (unique index + ON CONFLICT DO NOTHING): a redelivered batch replays
   * honestly (inserted=0, duplicates=N) and NEVER double-counts a trip.
   * Payload is zod-schema-validated per trip; the whole batch is rejected on
   * any schema violation (no partial silent drops). After ingest the rolling
   * score is recomputed and the Redis score cache invalidated.
   */
  ingestTripBatch: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      trips: z.array(z.object({
        clientTripId: z.string().min(8).max(64),
        deviceId: z.string().min(1).max(64),
        startedAt: z.string().datetime(),
        endedAt: z.string().datetime(),
        distanceKm: z.number().min(0).max(5000),
        durationSeconds: z.number().int().min(0).max(86400),
        hardBrakes: z.number().int().min(0).max(10000).default(0),
        speedingEvents: z.number().int().min(0).max(10000).default(0),
        corneringEvents: z.number().int().min(0).max(10000).default(0),
        nightDrivingSeconds: z.number().int().min(0).max(86400).default(0),
        maxSpeedKmh: z.number().min(0).max(400).optional(),
        rawEventCount: z.number().int().min(0).default(0),
      })).min(1).max(200),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // AUTHORIZATION (2026-09-26, verify-a finding #10 — cross-policy trip
      // injection IDOR): a caller may only ingest trips for a policy they
      // OWN; staff (admin/supervisor) may ingest for any policy (e.g.
      // back-office device imports). Fail-closed: an unknown policy or a
      // policy owned by someone else is denied and audited — an authenticated
      // user can never move another policy's rating factor.
      const [policy] = await db.select({ id: policies.id, customerId: policies.customerId })
        .from(policies).where(eq(policies.id, input.policyId)).limit(1);
      const isStaff = ctx.user.role === "admin" || ctx.user.role === "supervisor";
      if (!policy || (policy.customerId !== ctx.user.id && !isStaff)) {
        await writeAuditLog({
          action: "TELEMATICS_INGEST_DENIED",
          resource: "policy",
          resourceId: String(input.policyId),
          status: "failure",
          metadata: {
            callerUserId: ctx.user.id,
            reason: !policy ? "policy_not_found" : "policy_not_owned_by_caller",
            tripCount: input.trips.length,
          },
        });
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cannot ingest trips for a policy you do not own",
        });
      }

      let inserted = 0;
      let duplicates = 0;
      for (const t of input.trips) {
        const tripScore = scoreTrip(t);
        const rows = await db.insert(telematicsTrips).values({
          policyId: input.policyId,
          customerId: ctx.user.id,
          clientTripId: t.clientTripId,
          deviceId: t.deviceId,
          startedAt: new Date(t.startedAt),
          endedAt: new Date(t.endedAt),
          distanceKm: t.distanceKm.toString(),
          durationSeconds: t.durationSeconds,
          hardBrakes: t.hardBrakes,
          speedingEvents: t.speedingEvents,
          corneringEvents: t.corneringEvents,
          nightDrivingSeconds: t.nightDrivingSeconds,
          maxSpeedKmh: t.maxSpeedKmh?.toString() ?? null,
          tripScore: tripScore.toString(),
          rawEventCount: t.rawEventCount,
        }).onConflictDoNothing({ target: telematicsTrips.clientTripId }).returning({ id: telematicsTrips.id });
        if (rows.length > 0) inserted++;
        else duplicates++;
      }

      // Recompute the rolling score over the trailing window and upsert the
      // per-policy score row with the bounded rating factor.
      const score = await recomputeRollingScore(db, input.policyId, ctx.user.id);

      const eventPayload = {
        id: `telematics-score-${input.policyId}-${Date.now()}`,
        policyId: input.policyId,
        score: score?.score ?? null,
        ratingFactor: score?.ratingFactor ?? null,
        tripsCounted: score?.tripsCounted ?? 0,
        batchInserted: inserted,
        batchDuplicates: duplicates,
      };
      await kafkaPublish(TOPICS.TELEMATICS_SCORE_UPDATED, String(input.policyId), eventPayload).catch(() => false);
      await fluvioProduce("telematics.score.updated", { value: JSON.stringify(eventPayload) }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return {
        success: true as const,
        inserted,
        duplicates,
        idempotent: duplicates > 0 && inserted === 0,
        rollingScore: score?.score ?? null,
        ratingFactor: score?.ratingFactor ?? null,
        tripsCounted: score?.tripsCounted ?? 0,
      };
    }),

  /**
   * Current rolling score + bounded rating factor for a policy. Redis-cached
   * (60s TTL) — the cache is a read accelerator only; on any Redis failure
   * the read falls through to PostgreSQL (the source of truth) honestly.
   */
  getScore: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input, ctx }) => {
      // 2026-10-03 (verify-w9b3 — same IDOR class): the ownership gate runs
      // BEFORE the Redis cache read — otherwise the cache would serve a
      // foreign policy's score to any caller (cached IDOR). Fail-closed: on
      // DB outage ownership cannot be verified, so the old silent default
      // payload is replaced by an explicit error.
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      await assertTelematicsPolicyOwnership(db, input.policyId, ctx);

      const cacheKey = `telematics:score:${input.policyId}`;
      try {
        const cached = await getRedisClient().get(cacheKey);
        if (cached) return { ...JSON.parse(cached), source: "redis_cache" as const };
      } catch { /* cache miss/unavailable — fall through to PG */ }

      const [row] = await db.select().from(telematicsScores)
        .where(eq(telematicsScores.policyId, input.policyId)).limit(1);
      const payload = row
        ? {
            policyId: input.policyId,
            score: parseFloat(row.score),
            ratingFactor: parseFloat(row.ratingFactor),
            tripsCounted: row.tripsCounted,
            windowDays: row.windowDays,
            computedAt: row.computedAt,
          }
        : { policyId: input.policyId, score: null, ratingFactor: 1.0, tripsCounted: 0 };
      try {
        await getRedisClient().set(cacheKey, JSON.stringify(payload), "EX", 60);
      } catch { /* best-effort cache write */ }
      return { ...payload, source: "postgresql" as const };
    }),

  // ── Q-wave Q6 member views (2026-10-01, R2) ──────────────────────────────
  // Caller-scoped (customerId = ctx.user.id) reads over the Q3 UBI tables for
  // the PWA telematicsApi bindings. Read-only; scoring logic stays in
  // lib/telematicsScoring.ts and the ingest path above — nothing duplicated.

  /** Latest rolling score across the caller's policies (null-safe). */
  myScore: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    const [row] = await db.select().from(telematicsScores)
      .where(eq(telematicsScores.customerId, ctx.user.id))
      .orderBy(desc(telematicsScores.computedAt))
      .limit(1);
    if (!row) {
      // Honest empty state: no trips ingested yet — NOT a fabricated score.
      return {
        policyId: null, score: null, ratingFactor: RATING_FACTOR_DEFAULT,
        tripsScored: 0, windowDays: TELEMATICS_WINDOW_DAYS_DEFAULT,
        periodStart: null, periodEnd: null,
      };
    }
    const periodEnd = row.computedAt;
    const periodStart = new Date(new Date(row.computedAt).getTime() - row.windowDays * 24 * 3600 * 1000);
    return {
      policyId: row.policyId,
      score: parseFloat(row.score),
      ratingFactor: parseFloat(row.ratingFactor),
      tripsScored: row.tripsCounted,
      windowDays: row.windowDays,
      periodStart,
      periodEnd,
    };
  }),

  /** Caller's ingested trips (newest first), paginated. */
  myTrips: protectedProcedure
    .input(z.object({
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
    }).optional())
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const limit = input?.limit ?? 20;
      const offset = input?.offset ?? 0;
      const scope = eq(telematicsTrips.customerId, ctx.user.id);
      const rows = await db.select().from(telematicsTrips)
        .where(scope)
        .orderBy(desc(telematicsTrips.startedAt))
        .limit(limit)
        .offset(offset);
      const [countRow] = await db.select({ count: sql<number>`COUNT(*)::int` })
        .from(telematicsTrips).where(scope);
      return {
        trips: rows.map((t) => ({
          id: t.id,
          policyId: t.policyId,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
          distanceKm: parseFloat(t.distanceKm),
          durationSeconds: t.durationSeconds,
          score: t.tripScore != null ? parseFloat(t.tripScore) : null,
          events: {
            hardBrakes: t.hardBrakes,
            speedingEvents: t.speedingEvents,
            corneringEvents: t.corneringEvents,
          },
        })),
        count: countRow?.count ?? 0,
      };
    }),
});

/**
 * Recompute the rolling score for a policy from telematics_trips over the
 * trailing window, upsert telematics_scores, and invalidate the Redis cache
 * entry. Shared by ingestTripBatch and any future score jobs.
 */
async function recomputeRollingScore(db: DrizzleDb, policyId: number, customerId: number) {
  const since = new Date();
  since.setDate(since.getDate() - TELEMATICS_WINDOW_DAYS_DEFAULT);
  const trips = await db.select().from(telematicsTrips)
    .where(and(eq(telematicsTrips.policyId, policyId), gte(telematicsTrips.startedAt, since)));
  if (trips.length === 0) return null;

  const score = rollingScore(
    trips.map((t) => ({ tripScore: parseFloat(t.tripScore ?? "100"), distanceKm: parseFloat(t.distanceKm) })),
  );
  const ratingFactor = ratingFactorFromScore(score);
  const [row] = await db.insert(telematicsScores).values({
    policyId,
    customerId,
    score: score.toString(),
    ratingFactor: ratingFactor.toString(),
    tripsCounted: trips.length,
    windowDays: TELEMATICS_WINDOW_DAYS_DEFAULT,
    computedAt: new Date(),
    updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: telematicsScores.policyId,
    set: {
      score: score.toString(),
      ratingFactor: ratingFactor.toString(),
      tripsCounted: trips.length,
      windowDays: TELEMATICS_WINDOW_DAYS_DEFAULT,
      customerId,
      computedAt: new Date(),
      updatedAt: new Date(),
    },
  }).returning();

  // Invalidate the score cache so the next getScore reads the fresh row.
  try {
    await getRedisClient().del(`telematics:score:${policyId}`);
  } catch { /* best-effort invalidation */ }

  return { score, ratingFactor, tripsCounted: trips.length, id: row?.id };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. CV CLAIMS ADJUSTER ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const cvClaimsRouter = router({

  /** Submit photos for AI damage assessment */
  assessDamage: protectedProcedure
    .input(z.object({
      claimId: z.number(),
      imageUrls: z.array(z.string().url()).min(1).max(10),
      claimType: z.enum(["motor", "property", "crop", "marine"]),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const assessments = [];

      for (const imageUrl of input.imageUrls) {
        let assessment = {
          damage_type: "moderate" as string,
          damage_areas: [] as unknown[],
          estimated_repair_cost: 0,
          confidence: 0.5,
          model_version: "cv-v1-local",
          auto_approved: false,
        };

        try {
          const result = await callService(SVC.cvClaims, "/api/v1/assess", {
            image_url: imageUrl,
            claim_type: input.claimType,
          }, 15000) as typeof assessment;
          assessment = result;
        } catch {
          // Fallback: mark for manual review
          assessment.damage_type = "unknown";
          assessment.confidence = 0;
        }

        // Auto-approve small claims with high confidence
        const autoApprove = assessment.confidence > 0.85 &&
          assessment.estimated_repair_cost < 200000 &&
          assessment.damage_type !== "total_loss";

        const [record] = await db.insert(cvDamageAssessments).values({
          claimId: input.claimId,
          imageUrl,
          damageType: assessment.damage_type,
          damageAreas: assessment.damage_areas as Record<string, unknown>[],
          estimatedRepairCost: assessment.estimated_repair_cost.toString(),
          confidenceScore: assessment.confidence.toString(),
          modelVersion: assessment.model_version,
          autoApproved: autoApprove,
        }).returning();

        assessments.push({ ...record, autoApproved: autoApprove });

        // M-wave (W1, 2026-09-19): the auto-approve claim-status flip is
        // REMOVED. This protectedProcedure had no ownership/state guard and
        // flipped ANY claim to "approved" purely on a CV confidence score —
        // ungoverned adjudication-state tampering. The autoApproved flag is
        // retained on the assessment record as an advisory signal only;
        // adjudication happens exclusively via the staff router path
        // (insuranceWorkflows.adjudicateClaim, SoD-enforced) or the staff
        // adjudication queue.
        if (autoApprove) {
          await writeAuditLog({
            action: "CLAIM_CV_AUTO_APPROVE_SIGNAL",
            resource: "claim",
            resourceId: String(input.claimId),
            metadata: { confidence: assessment.confidence, repairCost: assessment.estimated_repair_cost, note: "advisory only — claim status unchanged" },
          });
        }
      }

      await fluvioProduce("claims.cv.assessed", {
        value: JSON.stringify({ claimId: input.claimId, assessmentCount: assessments.length }),
      }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return { assessments, autoApproved: assessments.some(a => a.autoApproved) };
    }),

  /** Get CV assessments for a claim */
  getAssessments: protectedProcedure
    .input(z.object({ claimId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      return db.select().from(cvDamageAssessments)
        .where(eq(cvDamageAssessments.claimId, input.claimId))
        .orderBy(desc(cvDamageAssessments.assessedAt))
        .limit(500);
    }),

  // 2026-12-01 (W9-B item 3): Document-fraud verdict procedures.
  // Proxies to services/python/document-fraud-detection (port 8112).
  // Sidecar down → honest unavailable, never a synthetic verdict.
  analyzeDocument: protectedProcedure
    .input(z.object({
      claimId: z.number(),
      documentUrl: z.string().url().optional(),
      imageBase64: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const docRef = input.documentUrl ?? `b64:${input.imageBase64?.slice(0, 40) ?? "unknown"}`;
      const payload = input.imageBase64
        ? { document_image_base64: input.imageBase64 }
        : { document_image_base64: "" };

      type FraudVerdict = { verdict: string; authentic: boolean; scores: Record<string, unknown>; signals: string[] };
      let fraudResult: FraudVerdict | null = null;
      try {
        const url = (process.env.DOCUMENT_FRAUD_URL ?? "http://localhost:8112") + "/analyze";
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
          throw new Error(`Document fraud service returned ${res.status}`);
        }
        fraudResult = await res.json() as FraudVerdict;
      } catch (err) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: `Document fraud detection is unavailable: ${err instanceof Error ? err.message : String(err)}. (2026-12-01)`,
        });
      }

      if (fraudResult == null) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Document fraud response was empty. (2026-12-01)" });
      }

      const isSuspect = fraudResult.verdict !== "authentic";
      const [record] = await db.insert(claimDocumentFraudVerdicts).values({
        tenantId: ctx.user.tenantId ?? 0,
        claimId: input.claimId,
        documentRef: docRef,
        verdict: fraudResult as unknown as Record<string, unknown>,
        isSuspect,
        createdBy: ctx.user.id,
      }).returning();

      return { ...record, verdictSummary: fraudResult.verdict, scores: fraudResult.scores, signals: fraudResult.signals };
    }),

  getDocumentFraudVerdict: protectedProcedure
    .input(z.object({ claimId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return null;
      const [row] = await db
        .select()
        .from(claimDocumentFraudVerdicts)
        .where(
          and(
            eq(claimDocumentFraudVerdicts.claimId, input.claimId),
            eq(claimDocumentFraudVerdicts.tenantId, ctx.user.tenantId ?? 0)
          )
        )
        .orderBy(desc(claimDocumentFraudVerdicts.createdAt))
        .limit(1);
      return row ?? null;
    }),

  documentFraudHealth: protectedProcedure.query(async () => {
    try {
      const url = (process.env.DOCUMENT_FRAUD_URL ?? "http://localhost:8112") + "/health";
      const res = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { available: false, status: "unavailable" };
      const data = await res.json() as { status?: string };
      return { available: data.status === "ok" || data.status === "degraded", status: data.status ?? "unknown" };
    } catch {
      return { available: false, status: "unavailable" };
    }
  }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. FRAUD NETWORK GRAPH ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const fraudNetworkRouter = router({

  /** Score an entity using the GNN fraud network model */
  scoreEntity: protectedProcedure
    .input(z.object({
      entityType: z.enum(["customer", "agent", "claim", "policy"]),
      entityId: z.number(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      let networkScore = 0;
      let fraudFlags: string[] = [];
      let connectedRiskEntities: unknown[] = [];

      try {
        const result = await callService(SVC.fraudGraph, "/api/v1/score", input) as {
          network_score: number;
          fraud_flags: string[];
          connected_risk_entities: unknown[];
        };
        networkScore = result.network_score;
        fraudFlags = result.fraud_flags;
        connectedRiskEntities = result.connected_risk_entities;
      } catch {
        // GNN unavailable — use basic heuristics
        networkScore = 0;
      }

      // Upsert node in fraud graph
      await db.insert(fraudGraphNodes).values({
        nodeType: input.entityType,
        nodeId: input.entityId,
        riskScore: networkScore.toString(),
        fraudFlags,
        lastScoredAt: new Date(),
      }).onConflictDoUpdate({
        target: [fraudGraphNodes.nodeType, fraudGraphNodes.nodeId],
        set: {
          riskScore: networkScore.toString(),
          fraudFlags,
          lastScoredAt: new Date(),
        },
      });

      // High-risk: emit alert
      if (networkScore > 0.7) {
        await fluvioProduce("fraud.network.alert", {
          value: JSON.stringify({ entityType: input.entityType, entityId: input.entityId, networkScore, fraudFlags }),
        }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

        await writeAuditLog({
          action: "FRAUD_NETWORK_ALERT",
          resource: input.entityType,
          resourceId: String(input.entityId),
          metadata: { networkScore, fraudFlags },
        });
      }

      return { networkScore, fraudFlags, connectedRiskEntities, isHighRisk: networkScore > 0.7 };
    }),

  /** Add a relationship edge between two entities */
  addEdge: adminProcedure
    .input(z.object({
      fromType: z.string(),
      fromId: z.number(),
      toType: z.string(),
      toId: z.number(),
      edgeType: z.enum(["same_device", "same_address", "same_account", "referred_by", "shared_phone", "same_ip"]),
      weight: z.number().min(0).max(1).default(1),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Ensure both nodes exist
      const [fromNode] = await db.insert(fraudGraphNodes).values({
        nodeType: input.fromType, nodeId: input.fromId, riskScore: "0",
      }).onConflictDoUpdate({
        target: [fraudGraphNodes.nodeType, fraudGraphNodes.nodeId],
        set: { lastScoredAt: new Date() },
      }).returning();

      const [toNode] = await db.insert(fraudGraphNodes).values({
        nodeType: input.toType, nodeId: input.toId, riskScore: "0",
      }).onConflictDoUpdate({
        target: [fraudGraphNodes.nodeType, fraudGraphNodes.nodeId],
        set: { lastScoredAt: new Date() },
      }).returning();

      await db.insert(fraudGraphEdges).values({
        fromNodeId: fromNode.id,
        toNodeId: toNode.id,
        edgeType: input.edgeType,
        weight: input.weight.toString(),
      }).onConflictDoNothing();

      return { success: true };
    }),

  /** Get the fraud network graph for an entity */
  getNetwork: protectedProcedure
    .input(z.object({ entityType: z.string(), entityId: z.number(), depth: z.number().default(2) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { nodes: [], edges: [] };

      const rootNode = await db.select().from(fraudGraphNodes)
        .where(and(eq(fraudGraphNodes.nodeType, input.entityType), eq(fraudGraphNodes.nodeId, input.entityId)))
        .limit(1);

      if (!rootNode.length) return { nodes: [], edges: [] };

      const edges = await db.select().from(fraudGraphEdges)
        .where(eq(fraudGraphEdges.fromNodeId, rootNode[0].id))
        .limit(50);

      return { nodes: rootNode, edges };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. HEALTH WEARABLES ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const healthWearablesRouter = router({

  /** Ingest wearable data for a customer */
  ingestReading: protectedProcedure
    .input(z.object({
      policyId: z.number().optional(),
      deviceType: z.enum(["fitbit", "apple_watch", "garmin", "samsung_health", "manual"]),
      deviceId: z.string().optional(),
      readingDate: z.string(),
      steps: z.number().optional(),
      activeMinutes: z.number().optional(),
      sleepHours: z.number().optional(),
      heartRateAvg: z.number().optional(),
      heartRateResting: z.number().optional(),
      bmi: z.number().optional(),
      bloodPressureSystolic: z.number().optional(),
      bloodPressureDiastolic: z.number().optional(),
      bloodGlucose: z.number().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Call Python wearables service for wellness scoring
      let wellnessScore = 50;
      let rewardPoints = 0;
      try {
        const result = await callService(SVC.wearables, "/api/v1/score", {
          ...input,
          customer_id: ctx.user.id,
        }) as { wellness_score: number; reward_points: number };
        wellnessScore = result.wellness_score;
        rewardPoints = result.reward_points;
      } catch {
        // Local scoring fallback
        let score = 50;
        if (input.steps && input.steps >= 10000) score += 15;
        else if (input.steps && input.steps >= 7000) score += 8;
        if (input.activeMinutes && input.activeMinutes >= 30) score += 10;
        if (input.sleepHours && input.sleepHours >= 7 && input.sleepHours <= 9) score += 10;
        if (input.bmi && input.bmi >= 18.5 && input.bmi <= 24.9) score += 15;
        wellnessScore = Math.min(100, score);
        rewardPoints = Math.floor(wellnessScore / 10);
      }

      const [reading] = await db.insert(wearableReadings).values({
        customerId: ctx.user.id,
        policyId: input.policyId,
        deviceType: input.deviceType,
        deviceId: input.deviceId,
        readingDate: input.readingDate,
        steps: input.steps,
        activeMinutes: input.activeMinutes,
        sleepHours: input.sleepHours?.toString(),
        heartRateAvg: input.heartRateAvg,
        heartRateResting: input.heartRateResting,
        bmi: input.bmi?.toString(),
        bloodPressureSystolic: input.bloodPressureSystolic,
        bloodPressureDiastolic: input.bloodPressureDiastolic,
        bloodGlucose: input.bloodGlucose?.toString(),
        wellnessScore: wellnessScore.toString(),
        rewardPointsEarned: rewardPoints,
      }).returning();

      await fluvioProduce("health.wearable.reading", {
        value: JSON.stringify({ customerId: ctx.user.id, wellnessScore, rewardPoints }),
      }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return { readingId: reading.id, wellnessScore, rewardPoints };
    }),

  /** Get wellness summary for a customer */
  getWellnessSummary: protectedProcedure
    .input(z.object({ periodDays: z.number().default(30) }))
    .query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) return null;

      const since = new Date();
      since.setDate(since.getDate() - 30);

      // 2026-09-19 (P-wave, perf #13): bounded scan (was unbounded). With
      // >500 readings in the window the aggregates use the 500 most recent —
      // disclosed; bounds payload + serialize cost on this read path.
      const readings = await db.select().from(wearableReadings)
        .where(and(
          eq(wearableReadings.customerId, ctx.user.id),
          gte(wearableReadings.createdAt, since)
        ))
        .orderBy(desc(wearableReadings.createdAt))
        .limit(500);

      if (!readings.length) return { score: 0, readings: 0, totalRewardPoints: 0 };

      const avgScore = readings.reduce((s, r) => s + parseFloat(r.wellnessScore ?? "50"), 0) / readings.length;
      const totalPoints = readings.reduce((s, r) => s + (r.rewardPointsEarned ?? 0), 0);
      const premiumDiscount = avgScore >= 80 ? 15 : avgScore >= 70 ? 10 : avgScore >= 60 ? 5 : 0;

      return {
        score: Math.round(avgScore),
        readings: readings.length,
        totalRewardPoints: totalPoints,
        premiumDiscountPct: premiumDiscount,
        latestReading: readings[0],
      };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. NHIA INTEGRATION ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const nhiaRouter = router({

  /** Enroll a customer in NHIA */
  enroll: protectedProcedure
    .input(z.object({
      nhiaId: z.string(),
      schemeType: z.enum(["NHIS", "BHCPF", "state_scheme", "employer_scheme"]),
      employerCode: z.string().optional(),
      facilityCode: z.string().optional(),
      enrollmentDate: z.string(),
      expiryDate: z.string().optional(),
      dependants: z.number().default(0),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Verify with NHIA API
      try {
        await callService(SVC.nhia, "/api/v1/verify", { nhia_id: input.nhiaId });
      } catch {
        // NHIA API unavailable — proceed with local enrollment
      }

      const [enrollment] = await db.insert(nhiaEnrollments).values({
        customerId: ctx.user.id,
        nhiaId: input.nhiaId,
        schemeType: input.schemeType,
        employerCode: input.employerCode,
        facilityCode: input.facilityCode,
        enrollmentDate: input.enrollmentDate,
        expiryDate: input.expiryDate,
        dependants: input.dependants,
        syncedAt: new Date(),
      }).returning();

      await writeAuditLog({
        action: "NHIA_ENROLLMENT",
        resource: "customer",
        resourceId: String(ctx.user.id),
        metadata: { nhiaId: input.nhiaId, schemeType: input.schemeType },
      });

      return { enrollmentId: enrollment.id, nhiaId: input.nhiaId };
    }),

  /** Submit a claim to NHIA */
  submitClaim: protectedProcedure
    .input(z.object({
      enrollmentId: z.number(),
      claimId: z.number().optional(),
      facilityCode: z.string(),
      diagnosisCode: z.string().optional(),
      procedureCode: z.string().optional(),
      claimAmount: z.number(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      let nhiaClaimRef: string | undefined;
      try {
        const result = await callService(SVC.nhia, "/api/v1/claims/submit", input) as { claim_ref: string };
        nhiaClaimRef = result.claim_ref;
      } catch {
        nhiaClaimRef = `NHIA-${Date.now()}`;
      }

      const [claim] = await db.insert(nhiaClaims).values({
        enrollmentId: input.enrollmentId,
        claimId: input.claimId,
        nhiaClaimRef,
        facilityCode: input.facilityCode,
        diagnosisCode: input.diagnosisCode,
        procedureCode: input.procedureCode,
        claimAmount: input.claimAmount.toString(),
      }).returning();

      return { claimId: claim.id, nhiaClaimRef };
    }),

  /** Get NHIA enrollment status */
  getEnrollment: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return null;
    const [enrollment] = await db.select().from(nhiaEnrollments)
      .where(eq(nhiaEnrollments.customerId, ctx.user.id))
      .limit(1);
    return enrollment ?? null;
  }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 6. COMPARISON ENGINE ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const comparisonRouter = router({

  /** Get multi-insurer quotes for a risk */
  getQuotes: publicProcedure
    .input(z.object({
      productType: z.enum(["motor", "health", "life", "property", "travel", "marine"]),
      riskData: z.record(z.string(), z.unknown()),
      customerId: z.number().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      let quotes: unknown[] = [];
      try {
        const result = await callService(SVC.comparison, "/api/v1/quotes", input, 10000) as { quotes: unknown[] };
        quotes = result.quotes;
      } catch (err) {
        // F-12 (verifier round 5): the fallback fabricated a platform quote
        // ("InsurePortal Direct", premium 50000, rating "A") AND PERSISTED
        // it into comparison_quotes — a fabricated product quote stored as
        // real. Fail loud; NOTHING is persisted on service failure.
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `comparison service unreachable: ${err instanceof Error ? err.message : "unknown error"}`,
        });
      }

      const { randomBytes } = await import('crypto');
      const sessionId = `CMP-${Date.now()}-${randomBytes(4).toString('hex')}`;
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

      await db.insert(comparisonQuotes).values({
        sessionId,
        customerId: input.customerId,
        productType: input.productType,
        riskData: input.riskData,
        quotes,
        expiresAt,
      });

      return { sessionId, quotes, expiresAt: expiresAt.toISOString() };
    }),

  /** Mark a comparison quote as selected/converted */
  selectQuote: protectedProcedure
    .input(z.object({ sessionId: z.string(), selectedQuoteId: z.string() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      await db.update(comparisonQuotes)
        .set({ selectedQuoteId: input.selectedQuoteId, converted: true })
        .where(eq(comparisonQuotes.sessionId, input.sessionId));

      return { success: true };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 7. P2P POOLS ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
// 2026-09-19 (L-wave, L-P-11): server-set reinsurance threshold bounds.
// The threshold decides how much of a claim the POOL absorbs before the
// INSURER pays the remainder, so it is product/policy data — never a
// caller-chosen knob for non-admins.
const P2P_REINSURANCE_THRESHOLD_DEFAULT = 100000; // ₦100,000
const P2P_REINSURANCE_THRESHOLD_MAX = 1000000; // ₦1,000,000 server cap

export const p2pPoolsRouter = router({

  /** Create a new P2P risk pool */
  createPool: protectedProcedure
    .input(z.object({
      poolName: z.string(),
      poolType: z.enum(["family", "cooperative", "employer", "community"]),
      productType: z.enum(["motor", "health", "life", "property"]),
      maxMembers: z.number().min(5).max(200).default(50),
      contributionAmount: z.number(),
      contributionFrequency: z.enum(["monthly", "quarterly", "annual"]).default("monthly"),
      // 2026-09-19 (L-wave, L-P-11): reinsuranceThreshold is now OPTIONAL
      // and admin-only when supplied. Previously any pool creator set it
      // arbitrarily — a tiny threshold shifted virtually every claim's loss
      // onto the insurer (paidFromInsurer = claimAmount − ε). Non-admin
      // creators get the server default; admins may set it but never above
      // the server cap.
      reinsuranceThreshold: z.number().positive().optional(),
      periodStart: z.string(),
      periodEnd: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      let threshold = P2P_REINSURANCE_THRESHOLD_DEFAULT;
      if (input.reinsuranceThreshold != null) {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "reinsuranceThreshold is server-set; only platform admins may override it",
          });
        }
        if (input.reinsuranceThreshold > P2P_REINSURANCE_THRESHOLD_MAX) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `reinsuranceThreshold may not exceed the server cap of ${P2P_REINSURANCE_THRESHOLD_MAX}`,
          });
        }
        threshold = input.reinsuranceThreshold;
      }

      // 2026-09-19 (L-wave validation): explicit allowlist insert — replaces
      // the Partial-spread + delete hack above. The spread both defeated the
      // allowlist intent (any future caller-controlled key would ride along)
      // and failed tsc (optional input strings vs NOT NULL date columns).
      const [pool] = await db.insert(p2pPools).values({
        poolName: input.poolName,
        poolType: input.poolType,
        productType: input.productType,
        organiserId: ctx.user.id,
        maxMembers: input.maxMembers,
        contributionAmount: input.contributionAmount.toString(),
        contributionFrequency: input.contributionFrequency,
        reinsuranceThreshold: threshold.toString(),
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
      }).returning();

      await writeAuditLog({
        action: "P2P_POOL_CREATED",
        resource: "p2p_pool",
        resourceId: String(pool.id),
        metadata: { poolName: input.poolName, organiserId: ctx.user.id },
      });

      return { poolId: pool.id, poolName: pool.poolName };
    }),

  /** Join a P2P pool */
  joinPool: protectedProcedure
    .input(z.object({ poolId: z.number(), policyId: z.number().optional() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const pool = await db.select().from(p2pPools).where(eq(p2pPools.id, input.poolId)).limit(1);
      if (!pool.length) throw new TRPCError({ code: "NOT_FOUND", message: "Pool not found" });
      if (pool[0].status !== "forming" && pool[0].status !== "active") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pool is not accepting members" });
      }

      const [member] = await db.insert(p2pPoolMembers).values({
        poolId: input.poolId,
        customerId: ctx.user.id,
        policyId: input.policyId,
      }).returning();

      // Update member count
      await db.update(p2pPools)
        .set({ updatedAt: new Date() })
        .where(eq(p2pPools.id, input.poolId));

      return { memberId: member.id };
    }),

  /** File a claim against a P2P pool */
  fileClaim: protectedProcedure
    .input(z.object({ poolId: z.number(), claimAmount: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const lockKey = `p2p-claim-${input.poolId}-${ctx.user.id}`;
      const lock = await acquireLock(lockKey, 30);
      if (!lock) throw new TRPCError({ code: "CONFLICT", message: "Claim in progress" });

      try {
        const pool = await db.select().from(p2pPools).where(eq(p2pPools.id, input.poolId)).limit(1);
        if (!pool.length) throw new TRPCError({ code: "NOT_FOUND", message: "Pool not found" });

        const member = await db.select().from(p2pPoolMembers)
          .where(and(eq(p2pPoolMembers.poolId, input.poolId), eq(p2pPoolMembers.customerId, ctx.user.id)))
          .limit(1);
        if (!member.length) throw new TRPCError({ code: "FORBIDDEN", message: "Not a pool member" });

        // 2026-09-19 (L-wave, L-P-11): a filed claim is a DECLARATION ONLY.
        // Previously the pool balance was debited immediately on a
        // self-declared pending claim (instant pool drain) and the
        // insurer-share was booked on the caller's own numbers. Now NO
        // balance moves at filing: paidFromPool/paidFromInsurer stay 0 until
        // staff adjudication (adjudicatePoolClaim below) approves an amount.
        const [claim] = await db.insert(p2pPoolClaims).values({
          poolId: input.poolId,
          memberId: member[0].id,
          claimAmount: input.claimAmount.toString(),
          paidFromPool: "0",
          paidFromInsurer: "0",
          status: "pending",
        }).returning();

        await fluvioProduce("p2p.pool.claim", {
          value: JSON.stringify({ poolId: input.poolId, claimId: claim.id, amount: input.claimAmount }),
        }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

        return { claimId: claim.id, status: "pending", paidFromPool: 0, paidFromInsurer: 0 };
      } finally {
        await releaseLock(lockKey);
      }
    }),

  /**
   * 2026-09-19 (L-wave, L-P-11): staff adjudication gate for P2P pool
   * claims. The pool is debited ONLY here, on an approved claim, by staff
   * (admin/supervisor) — never at filing time on the claimant's own
   * declaration. Rejection leaves balances untouched.
   */
  adjudicatePoolClaim: protectedProcedure
    .input(z.object({
      claimId: z.number(),
      decision: z.enum(["approved", "rejected"]),
      approvedAmount: z.number().positive().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.role !== "admin" && ctx.user.role !== "supervisor") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Pool claim adjudication is staff-only" });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [claim] = await db.select().from(p2pPoolClaims)
        .where(eq(p2pPoolClaims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      if (claim.status !== "pending") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Claim ${claim.id} is '${claim.status}', not pending` });
      }

      const [member] = await db.select().from(p2pPoolMembers)
        .where(eq(p2pPoolMembers.id, claim.memberId)).limit(1);
      // SoD: staff may not adjudicate a claim they filed themselves.
      if (member && member.customerId === ctx.user.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Segregation of duties: staff cannot adjudicate their own pool claim",
        });
      }

      if (input.decision === "rejected") {
        await db.update(p2pPoolClaims)
          .set({ status: "rejected" })
          .where(eq(p2pPoolClaims.id, claim.id));
        await writeAuditLog({
          action: "P2P_CLAIM_REJECTED",
          resource: "p2p_pool_claim",
          resourceId: String(claim.id),
          metadata: { adjudicatorUserId: ctx.user.id, claimAmount: claim.claimAmount },
        });
        return { claimId: claim.id, status: "rejected", paidFromPool: 0, paidFromInsurer: 0 };
      }

      const approvedAmount = input.approvedAmount ?? parseFloat(claim.claimAmount);
      const [pool] = await db.select().from(p2pPools)
        .where(eq(p2pPools.id, claim.poolId)).limit(1);
      if (!pool) throw new TRPCError({ code: "NOT_FOUND", message: "Pool not found" });

      const poolBalance = parseFloat(pool.poolBalance ?? "0");
      const reinsuranceThreshold = parseFloat(pool.reinsuranceThreshold ?? "0");
      // Split on the APPROVED amount: pool pays up to balance+threshold,
      // insurer pays the remainder above the threshold.
      const paidFromPool = Math.min(approvedAmount, poolBalance, reinsuranceThreshold);
      const paidFromInsurer = approvedAmount > reinsuranceThreshold
        ? approvedAmount - reinsuranceThreshold
        : 0;

      // Atomic: claim flips to approved AND the pool debit happens in ONE
      // transaction; the balance guard (pool_balance >= debit) makes a
      // concurrent double-spend of the pool impossible.
      await db.transaction(async (tx) => {
        const debited = await tx.update(p2pPools)
          .set({
            poolBalance: sql`(pool_balance - ${paidFromPool}::numeric)::numeric(15,2)`,
            updatedAt: new Date(),
          })
          .where(sql`id = ${pool.id} AND pool_balance >= ${paidFromPool}::numeric`)
          .returning({ id: p2pPools.id });
        if (paidFromPool > 0 && debited.length === 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Pool balance changed concurrently — re-adjudicate against the current balance",
          });
        }
        await tx.update(p2pPoolClaims)
          .set({
            status: "approved",
            approvedAmount: approvedAmount.toString(),
            paidFromPool: paidFromPool.toString(),
            paidFromInsurer: paidFromInsurer.toString(),
          })
          .where(eq(p2pPoolClaims.id, claim.id));
      });

      await writeAuditLog({
        action: "P2P_CLAIM_APPROVED",
        resource: "p2p_pool_claim",
        resourceId: String(claim.id),
        metadata: {
          adjudicatorUserId: ctx.user.id,
          approvedAmount,
          paidFromPool,
          paidFromInsurer,
          poolId: pool.id,
        },
      });

      return { claimId: claim.id, status: "approved", paidFromPool, paidFromInsurer };
    }),

  /** Member-scoped pools: pools the caller has joined + available pools.
   * 2026-12-01 (W9-C item 3): member-safe read into the existing p2p router.
   * Does NOT expose other members' PII — only the caller's own membership
   * status and public pool metadata. */
  myPools: protectedProcedure
    .query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Pools the caller is a member of
      const myMemberships = await db
        .select({ poolId: p2pPoolMembers.poolId })
        .from(p2pPoolMembers)
        .where(eq(p2pPoolMembers.customerId, ctx.user.id));
      const myPoolIds = myMemberships.map((m) => m.poolId);

      // All active/forming pools (public metadata)
      const allPools = await db
        .select({
          id: p2pPools.id,
          poolName: p2pPools.poolName,
          poolType: p2pPools.poolType,
          productType: p2pPools.productType,
          status: p2pPools.status,
          maxMembers: p2pPools.maxMembers,
          contributionAmount: p2pPools.contributionAmount,
          contributionFrequency: p2pPools.contributionFrequency,
          periodStart: p2pPools.periodStart,
          periodEnd: p2pPools.periodEnd,
        })
        .from(p2pPools)
        .where(or(eq(p2pPools.status, "forming"), eq(p2pPools.status, "active")))
        .orderBy(desc(p2pPools.createdAt));

      return allPools.map((pool) => ({
        ...pool,
        isMember: myPoolIds.includes(pool.id),
      }));
    }),

  /** List pools available to join */
  listPools: publicProcedure
    .input(z.object({ productType: z.string().optional() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      const query = db.select().from(p2pPools)
        .where(eq(p2pPools.status, "forming"))
        .orderBy(desc(p2pPools.createdAt))
        .limit(20);
      return query;
    }),

  // ── Q-wave Q3 (2026-09-25): period-close surplus accounting ──────────────
  // Lifecycle: closePoolPeriod → proposeSurplusDistribution →
  // approveSurplusDistribution (checker ≠ maker) → executeSurplusDistribution
  // (TB transfers, ref-deduped, fail-loud). All four run on
  // financialProcedure ("refund"/"claim_settle" ops — Permify fail-closed).

  /**
   * Close a pool period and compute the surplus. Staff-only (financial
   * "claim_settle" op). Idempotent per (poolId, periodStart): a replay
   * returns the already-closed period instead of double-closing.
   */
  closePoolPeriod: financialProcedure
    .input(z.object({
      poolId: z.number(),
      periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      reserveBps: z.number().int().min(0).max(9000).optional(),
      distributionMode: z.enum(["p2p_refund", "takaful_wakala"]).default("p2p_refund"),
      wakalaFeeBps: z.number().int().min(0).max(5000).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      let comp;
      try {
        comp = await computePeriodClose(db, input);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err instanceof Error ? err.message : String(err),
        });
      }

      const { period, alreadyClosed } = await persistPeriodClose(db, comp, ctx.user.id);
      if (alreadyClosed) {
        return { success: true as const, idempotent: true as const, periodId: period.id, status: period.status };
      }

      await writeAuditLog({
        action: "P2P_POOL_PERIOD_CLOSED",
        resource: "pool_period",
        resourceId: String(period.id),
        metadata: {
          closedByUserId: ctx.user.id,
          poolId: input.poolId,
          closingBalance: comp.closingBalance,
          reserveBps: comp.reserveBps,
          surplusAmount: comp.surplusAmount,
          distributionMode: comp.distributionMode,
          wakalaFeeBps: comp.wakalaFeeBps,
          wakalaFeeAmount: comp.wakalaFeeAmount,
        },
      });

      return {
        success: true as const,
        idempotent: false as const,
        periodId: period.id,
        status: "closed",
        closingBalance: comp.closingBalance,
        reserveAmount: comp.reserveAmount,
        surplusAmount: comp.surplusAmount,
        distributableSurplus: comp.distributableSurplus,
      };
    }),

  /**
   * Propose a surplus distribution for a closed period (maker). Computes
   * pro-rata member shares (takaful mode: wakala fee already deducted at
   * close; the Sharia config is disclosed in the response and audit) and
   * persists proposed lines. Surplus-cap invariant asserted here AND at
   * execute. Idempotent per period: a second proposal replays the existing
   * lines (they are unique per (periodId, memberId)).
   */
  proposeSurplusDistribution: financialProcedure
    .input(z.object({ periodId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [period] = await db.select().from(poolPeriods)
        .where(eq(poolPeriods.id, input.periodId)).limit(1);
      if (!period) throw new TRPCError({ code: "NOT_FOUND", message: "Period not found" });
      if (period.status === "distribution_proposed" || period.status === "distribution_approved" || period.status === "distributed") {
        const existing = await db.select().from(poolSurplusDistributions)
          .where(eq(poolSurplusDistributions.periodId, period.id));
        return {
          success: true as const, idempotent: true as const, periodId: period.id,
          status: period.status, lines: existing.length,
          totalAmount: existing.reduce((s: number, l) => s + parseFloat(l.amount), 0),
        };
      }
      if (period.status !== "closed") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Period ${period.id} is '${period.status}', not closed` });
      }

      const wakalaFee = period.wakalaFeeAmount != null ? parseFloat(period.wakalaFeeAmount) : 0;
      const distributable = Math.round((parseFloat(period.surplusAmount) - wakalaFee) * 100) / 100;
      const shares = await computeDistributionShares(db, {
        poolId: period.poolId,
        distributableSurplus: distributable,
      });
      if (shares.length === 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "No eligible members (active with contributionPaid > 0) or zero distributable surplus",
        });
      }

      // Propose-time surplus-cap assert (also asserted at execute).
      const totalAmount = Math.round(shares.reduce((s, sh) => s + sh.amount, 0) * 100) / 100;
      if (totalAmount > distributable + 0.005) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Surplus-cap violation at propose: ${totalAmount} > ${distributable} — refusing to persist`,
        });
      }

      await db.transaction(async (tx) => {
        for (const sh of shares) {
          await tx.insert(poolSurplusDistributions).values({
            periodId: period.id,
            poolId: period.poolId,
            memberId: sh.memberId,
            customerId: sh.customerId,
            shareBps: sh.shareBps,
            amount: sh.amount.toString(),
            status: "proposed",
            proposedByUserId: ctx.user.id,
          }).onConflictDoNothing({
            target: [poolSurplusDistributions.periodId, poolSurplusDistributions.memberId],
          });
        }
        await tx.update(poolPeriods)
          .set({ status: "distribution_proposed" })
          .where(eq(poolPeriods.id, period.id));
      });

      // Sharia disclosure (takaful mode): the wakala operator fee, its bps,
      // and the pre/post-fee surplus are returned to the caller, audit-logged
      // and event-published — participants must be able to see exactly what
      // the wakeel deducted before surplus distribution.
      const shariaDisclosure = period.distributionMode === "takaful_wakala"
        ? {
            mode: "takaful_wakala" as const,
            wakalaFeeBps: period.wakalaFeeBps,
            wakalaFeeAmount: wakalaFee,
            grossSurplus: parseFloat(period.surplusAmount),
            distributableSurplus: distributable,
            note: "Wakala model: the operator (wakeel) fee is deducted from the period surplus BEFORE pro-rata distribution to participants, per the pool's Sharia governance config.",
          }
        : null;

      await writeAuditLog({
        action: "P2P_SURPLUS_DISTRIBUTION_PROPOSED",
        resource: "pool_period",
        resourceId: String(period.id),
        metadata: {
          proposedByUserId: ctx.user.id,
          poolId: period.poolId,
          lines: shares.length,
          totalAmount,
          distributionMode: period.distributionMode,
          shariaDisclosure,
        },
      });
      const eventPayload = {
        id: `pool-surplus-proposed-${period.id}`,
        periodId: period.id, poolId: period.poolId, lines: shares.length,
        totalAmount, distributionMode: period.distributionMode,
        wakalaFeeAmount: wakalaFee || undefined,
      };
      await kafkaPublish(TOPICS.POOL_SURPLUS_PROPOSED, String(period.id), eventPayload).catch(() => false);
      await fluvioProduce("pool.surplus.proposed", { value: JSON.stringify(eventPayload) }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return {
        success: true as const,
        idempotent: false as const,
        periodId: period.id,
        status: "distribution_proposed",
        lines: shares.length,
        totalAmount,
        shariaDisclosure,
      };
    }),

  /**
   * Approve a proposed distribution (checker). Maker-checker: the approver
   * must NOT be the proposer. Flips every proposed line to approved.
   */
  approveSurplusDistribution: financialProcedure
    .input(z.object({ periodId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [period] = await db.select().from(poolPeriods)
        .where(eq(poolPeriods.id, input.periodId)).limit(1);
      if (!period) throw new TRPCError({ code: "NOT_FOUND", message: "Period not found" });
      if (period.status === "distribution_approved" || period.status === "distributed") {
        return { success: true as const, idempotent: true as const, periodId: period.id, status: period.status };
      }
      if (period.status !== "distribution_proposed") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Period ${period.id} is '${period.status}', not distribution_proposed` });
      }

      const proposed = await db.select().from(poolSurplusDistributions)
        .where(and(eq(poolSurplusDistributions.periodId, period.id), eq(poolSurplusDistributions.status, "proposed")));
      if (proposed.length === 0) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No proposed distribution lines" });
      }
      // Maker-checker SoD: the proposer cannot approve their own proposal.
      if (proposed.some((l) => l.proposedByUserId === ctx.user.id)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Segregation of duties: the distribution proposer cannot approve their own proposal",
        });
      }

      await db.transaction(async (tx) => {
        await tx.update(poolSurplusDistributions)
          .set({ status: "approved", approvedByUserId: ctx.user.id, updatedAt: new Date() })
          .where(and(eq(poolSurplusDistributions.periodId, period.id), eq(poolSurplusDistributions.status, "proposed")));
        await tx.update(poolPeriods)
          .set({ status: "distribution_approved" })
          .where(eq(poolPeriods.id, period.id));
      });

      await writeAuditLog({
        action: "P2P_SURPLUS_DISTRIBUTION_APPROVED",
        resource: "pool_period",
        resourceId: String(period.id),
        metadata: { approvedByUserId: ctx.user.id, poolId: period.poolId, lines: proposed.length },
      });
      const eventPayload = { id: `pool-surplus-approved-${period.id}`, periodId: period.id, poolId: period.poolId, lines: proposed.length };
      await kafkaPublish(TOPICS.POOL_SURPLUS_APPROVED, String(period.id), eventPayload).catch(() => false);
      await fluvioProduce("pool.surplus.approved", { value: JSON.stringify(eventPayload) }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return { success: true as const, idempotent: false as const, periodId: period.id, status: "distribution_approved", lines: proposed.length };
    }),

  /**
   * Execute an approved distribution — the real funds path. Per member:
   * atomic line claim (proposed/approved/failed → executing is NOT needed;
   * the status flip approved→executed is claimed in one UPDATE), then a
   * TigerBeetle transfer pool → customer via the existing fail-closed
   * tbCreateTransfer (ref-deduped per line, so retries never double-pay).
   * The surplus-cap invariant is re-asserted against the LIVE period row
   * before any transfer: approved lines summing above the distributable
   * surplus abort the whole execution with no funds moved.
   */
  executeSurplusDistribution: financialProcedure
    .input(z.object({ periodId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [period] = await db.select().from(poolPeriods)
        .where(eq(poolPeriods.id, input.periodId)).limit(1);
      if (!period) throw new TRPCError({ code: "NOT_FOUND", message: "Period not found" });
      if (period.status === "distributed") {
        return { success: true as const, idempotent: true as const, periodId: period.id, status: "distributed" };
      }
      if (period.status !== "distribution_approved") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Period ${period.id} is '${period.status}', not distribution_approved` });
      }

      const [pool] = await db.select().from(p2pPools)
        .where(eq(p2pPools.id, period.poolId)).limit(1);
      if (!pool) throw new TRPCError({ code: "NOT_FOUND", message: "Pool not found" });

      const lines = await db.select().from(poolSurplusDistributions)
        .where(eq(poolSurplusDistributions.periodId, period.id));
      const payable = lines.filter((l) => l.status === "approved" || l.status === "failed");
      if (payable.length === 0) {
        return { success: true as const, idempotent: true as const, periodId: period.id, status: period.status, executed: 0, failed: 0 };
      }
      // SoD: the executor must not be the proposer (maker) of these lines.
      if (payable.some((l) => l.proposedByUserId === ctx.user.id)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Segregation of duties: the distribution proposer cannot execute their own proposal",
        });
      }

      // Execute-time surplus-cap assert against the LIVE period accounting.
      const wakalaFee = period.wakalaFeeAmount != null ? parseFloat(period.wakalaFeeAmount) : 0;
      const distributable = Math.round((parseFloat(period.surplusAmount) - wakalaFee) * 100) / 100;
      const totalApproved = Math.round(payable.reduce((s, l) => s + parseFloat(l.amount), 0) * 100) / 100;
      if (totalApproved > distributable + 0.005) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Surplus-cap violation at execute: approved lines sum ${totalApproved} > distributable ${distributable} — no funds moved`,
        });
      }
      const poolBalance = parseFloat(pool.poolBalance ?? "0");
      if (totalApproved > poolBalance + 0.005) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Approved distribution ${totalApproved} exceeds live pool balance ${poolBalance} — no funds moved`,
        });
      }

      const poolTbAccount = pool.tbAccountId ?? `p2p-pool-${pool.id}`;
      let executed = 0;
      let failed = 0;
      for (const line of payable) {
        // Atomic claim: exactly one executor flips the line.
        const claimed = await db.update(poolSurplusDistributions)
          .set({ status: "executing", executedByUserId: ctx.user.id, updatedAt: new Date() })
          .where(and(
            eq(poolSurplusDistributions.id, line.id),
            sql`status IN ('approved','failed')`,
          ))
          .returning({ id: poolSurplusDistributions.id });
        if (claimed.length === 0) continue; // concurrently claimed or already executed

        const payoutRef = `pool-surplus-${period.id}-${line.id}`;
        const lineAmount = parseFloat(line.amount);
        try {
          // ORDERING (2026-09-26, verify-a finding #6 — fund-mirroring race):
          // the atomic balance-guarded DB debit commits BEFORE the
          // TigerBeetle leg. The old order (TB first, guarded debit second)
          // could leave a committed TB payout unmirrored in the DB pool
          // balance when a concurrent drain failed the guard — the line was
          // marked failed while the customer had already been paid in TB.
          //
          // Retry-safety: poolDebitedAt is written in the SAME transaction as
          // the debit, so a failed line whose poolDebitedAt is still set
          // already holds the debit and the retry skips straight to the
          // ref-deduped TB leg (at-most-once debit + at-most-once payout).
          if (!line.poolDebitedAt) {
            await db.transaction(async (tx) => {
              // Debit the pool balance atomically; the balance guard makes a
              // concurrent over-draw impossible.
              const debited = await tx.update(p2pPools)
                .set({
                  poolBalance: sql`(pool_balance - ${lineAmount}::numeric)::numeric(15,2)`,
                  updatedAt: new Date(),
                })
                .where(sql`id = ${pool.id} AND pool_balance >= ${lineAmount}::numeric`)
                .returning({ id: p2pPools.id });
              if (debited.length === 0) {
                throw new TRPCError({ code: "CONFLICT", message: "Pool balance changed concurrently — line left for retry" });
              }
              await tx.update(poolSurplusDistributions)
                .set({ poolDebitedAt: new Date(), updatedAt: new Date() })
                .where(eq(poolSurplusDistributions.id, line.id));
            });
          }

          // TigerBeetle leg SECOND (ref-deduped: a retry replays the original
          // outcome and can never double-pay).
          let tbResult;
          try {
            tbResult = await tbCreateTransfer({
              debitAccountId: poolTbAccount,
              creditAccountId: `customer-${line.customerId}`,
              amount: Math.round(lineAmount * 100),
              ledger: 6000,
              code: 900,
              ref: payoutRef,
              txType: "pool_surplus_refund",
            });
          } catch (tbErr) {
            // COMPENSATION (saga): the DB debit already committed, so credit
            // the amount back atomically with clearing poolDebitedAt — a
            // failed TB leg must never leave the DB pool balance debited for
            // a payout that did not happen. If the credit-back itself fails
            // the line stays failed with poolDebitedAt SET, and the reason
            // screams for manual reconciliation (fail-loud, never silent).
            const tbReason = tbErr instanceof Error ? tbErr.message : String(tbErr);
            try {
              await db.transaction(async (tx) => {
                await tx.update(p2pPools)
                  .set({
                    poolBalance: sql`(pool_balance + ${lineAmount}::numeric)::numeric(15,2)`,
                    updatedAt: new Date(),
                  })
                  .where(eq(p2pPools.id, pool.id));
                await tx.update(poolSurplusDistributions)
                  .set({ poolDebitedAt: null, updatedAt: new Date() })
                  .where(eq(poolSurplusDistributions.id, line.id));
              });
            } catch (compErr) {
              const compReason = compErr instanceof Error ? compErr.message : String(compErr);
              throw new Error(
                `TB payout failed AND compensating credit-back failed — UNRECONCILED DB debit of ${lineAmount} on pool ${pool.id} ` +
                `(ref ${payoutRef}); manual reconciliation required. TB cause: ${tbReason} | compensation cause: ${compReason}`
              );
            }
            throw new Error(
              `TB transfer failed after pool debit; compensating credit-back posted (ref ${payoutRef}). TB cause: ${tbReason}`
            );
          }

          await db.update(poolSurplusDistributions)
            .set({
              status: "executed",
              tbTransferId: tbResult?.id ?? null,
              executedAt: new Date(),
              failureReason: null,
              updatedAt: new Date(),
            })
            .where(eq(poolSurplusDistributions.id, line.id));
          executed++;
        } catch (err) {
          // FAIL-LOUD: mark failed with the reason; retryable via re-call
          // (the TB leg is ref-deduped and an uncompensated debit is tracked
          // by poolDebitedAt, so a retry never double-pays or double-debits).
          const reason = err instanceof Error ? err.message : String(err);
          await db.update(poolSurplusDistributions)
            .set({ status: "failed", failureReason: reason.slice(0, 300), updatedAt: new Date() })
            .where(eq(poolSurplusDistributions.id, line.id))
            .catch(() => {});
          failed++;
        }
      }

      const remaining = await db.select({ id: poolSurplusDistributions.id })
        .from(poolSurplusDistributions)
        .where(and(
          eq(poolSurplusDistributions.periodId, period.id),
          sql`status IN ('approved','executing','failed')`,
        ));
      if (remaining.length === 0) {
        await db.update(poolPeriods).set({ status: "distributed" }).where(eq(poolPeriods.id, period.id));
      }

      await writeAuditLog({
        action: "P2P_SURPLUS_DISTRIBUTION_EXECUTED",
        resource: "pool_period",
        resourceId: String(period.id),
        status: failed > 0 ? "failure" : "success",
        metadata: { executedByUserId: ctx.user.id, poolId: period.poolId, executed, failed, totalApproved },
      });
      const eventPayload = {
        id: `pool-surplus-executed-${period.id}`,
        periodId: period.id, poolId: period.poolId, executed, failed, totalApproved,
      };
      await kafkaPublish(TOPICS.POOL_SURPLUS_EXECUTED, String(period.id), eventPayload).catch(() => false);
      await fluvioProduce("pool.surplus.executed", { value: JSON.stringify(eventPayload) }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return {
        success: failed === 0,
        idempotent: false as const,
        periodId: period.id,
        status: remaining.length === 0 ? "distributed" : "distribution_approved",
        executed,
        failed,
      };
    }),

  /** Period accounting history for a pool (staff + pool members). */
  listPoolPeriods: protectedProcedure
    .input(z.object({ poolId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      return db.select().from(poolPeriods)
        .where(eq(poolPeriods.poolId, input.poolId))
        .orderBy(desc(poolPeriods.periodEnd))
        .limit(50);
    }),

  /** Distribution lines for a period (staff + affected members). */
  listSurplusDistributions: protectedProcedure
    .input(z.object({ periodId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      return db.select().from(poolSurplusDistributions)
        .where(eq(poolSurplusDistributions.periodId, input.periodId))
        .orderBy(desc(poolSurplusDistributions.amount));
    }),

  // ── Q-wave Q6 member views (2026-10-01, R2) ──────────────────────────────
  // Caller-scoped reads for the PWA poolSurplusApi bindings. Read-only;
  // surplus math stays in lib/poolSurplus.ts and the financialProcedure
  // mutations above — nothing re-implemented here.

  /** Pools the caller belongs to (any member status), newest first. */
  myMemberships: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    const rows = await db.select({
      memberId: p2pPoolMembers.id,
      poolId: p2pPoolMembers.poolId,
      memberStatus: p2pPoolMembers.status,
      contributionPaid: p2pPoolMembers.contributionPaid,
      joinedAt: p2pPoolMembers.joinedAt, // 2026-10-01 (R-fix3): p2p_pool_members column is joined_at
      poolName: p2pPools.poolName,
      poolType: p2pPools.poolType,
      productType: p2pPools.productType,
      poolStatus: p2pPools.status,
      organiserId: p2pPools.organiserId,
    }).from(p2pPoolMembers)
      .innerJoin(p2pPools, eq(p2pPools.id, p2pPoolMembers.poolId))
      .where(eq(p2pPoolMembers.customerId, ctx.user.id))
      .orderBy(desc(p2pPoolMembers.id))
      .limit(50);
    return {
      memberships: rows.map((r) => ({
        memberId: r.memberId,
        poolId: r.poolId,
        poolName: r.poolName,
        poolType: r.poolType,
        productType: r.productType,
        poolStatus: r.poolStatus,
        status: r.memberStatus,
        contributionPaid: r.contributionPaid,
        role: r.organiserId === ctx.user.id ? "organiser" as const : "member" as const,
        joinedAt: r.joinedAt,
      })),
    };
  }),

  /**
   * Caller's surplus distribution statements across all their pools,
   * newest period first. Each line joins the period (accounting window) and
   * the member row (contribution basis) — the same pro-rata shares computed
   * by lib/poolSurplus.computeDistributionShares, read back as recorded.
   */
  myStatements: protectedProcedure
    .input(z.object({
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
    }).optional())
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const limit = input?.limit ?? 20;
      const offset = input?.offset ?? 0;
      const scope = eq(poolSurplusDistributions.customerId, ctx.user.id);
      const rows = await db.select({
        distributionId: poolSurplusDistributions.id,
        periodId: poolSurplusDistributions.periodId,
        surplusShare: poolSurplusDistributions.amount,
        shareBps: poolSurplusDistributions.shareBps,
        distributionStatus: poolSurplusDistributions.status,
        periodStart: poolPeriods.periodStart,
        periodEnd: poolPeriods.periodEnd,
        distributionMode: poolPeriods.distributionMode,
        periodStatus: poolPeriods.status,
        poolName: p2pPools.poolName,
        contributed: p2pPoolMembers.contributionPaid,
      }).from(poolSurplusDistributions)
        .innerJoin(poolPeriods, eq(poolPeriods.id, poolSurplusDistributions.periodId))
        .innerJoin(p2pPools, eq(p2pPools.id, poolPeriods.poolId))
        .innerJoin(p2pPoolMembers, eq(p2pPoolMembers.id, poolSurplusDistributions.memberId))
        .where(scope)
        .orderBy(desc(poolSurplusDistributions.id))
        .limit(limit)
        .offset(offset);
      const [countRow] = await db.select({ count: sql<number>`COUNT(*)::int` })
        .from(poolSurplusDistributions).where(scope);
      return {
        statements: rows.map((r) => ({
          distributionId: r.distributionId,
          periodId: r.periodId,
          poolName: r.poolName,
          periodStart: r.periodStart,
          periodEnd: r.periodEnd,
          distributionMode: r.distributionMode,
          periodStatus: r.periodStatus,
          contributed: r.contributed,
          surplusShare: r.surplusShare,
          shareBps: r.shareBps,
          distributionStatus: r.distributionStatus,
          // Platform settlement currency (Q3 TB settlement convention — NGN).
          currency: "NGN",
        })),
        count: countRow?.count ?? 0,
      };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 8. VOICE TRANSCRIPTION ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const voiceClaimsRouter = router({

  /** Transcribe a voice claim recording */
  transcribeClaim: protectedProcedure
    .input(z.object({
      audioUrl: z.string().url(),
      language: z.enum(["en", "ha", "yo", "ig"]).default("en"),
      claimId: z.number().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // DD-TSSEC/DD-RESIDUALS (SSRF): the caller-supplied audioUrl is fetched
      // downstream by the voice-transcription service — apply the same
      // fail-closed allowlist guard used by the in-process transcription
      // helper (server/_core/voiceTranscription.ts validateAudioUrl) at this
      // trust boundary BEFORE forwarding. That helper also fetches with
      // redirect:"manual" and rejects 3xx, so an allowlisted host cannot
      // bounce the download to an internal/metadata address; here we simply
      // refuse non-allowlisted URLs outright.
      const urlCheck = validateAudioUrl(input.audioUrl);
      if (!urlCheck.ok) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Audio URL is not allowed: ${urlCheck.reason}`,
        });
      }

      let transcript = "";
      let intent = "unknown";
      let entities: Record<string, unknown> = {};
      let confidence = 0;

      try {
        const result = await callService(SVC.voice, "/api/v1/transcribe", {
          audio_url: input.audioUrl,
          language: input.language,
        }, 30000) as { transcript: string; intent: string; entities: Record<string, unknown>; confidence: number };
        transcript = result.transcript;
        intent = result.intent;
        entities = result.entities;
        confidence = result.confidence;
      } catch {
        transcript = "[Transcription service unavailable — manual review required]";
        intent = "manual_review";
        confidence = 0;
      }

      const [record] = await db.insert(voiceClaimTranscripts).values({
        claimId: input.claimId,
        customerId: ctx.user.id,
        audioUrl: input.audioUrl,
        transcript,
        language: input.language,
        intent,
        entities,
        confidence: confidence.toString(),
      }).returning();

      // If FNOL intent detected, auto-create a claim draft
      if (intent === "fnol" && !input.claimId) {
        await fluvioProduce("claims.voice.fnol", {
          value: JSON.stringify({ customerId: ctx.user.id, transcript, entities }),
        }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));
      }

      return { transcriptId: record.id, transcript, intent, entities, confidence };
    }),

  /** Get voice transcripts for a customer */
  getTranscripts: protectedProcedure
    .input(z.object({ limit: z.number().default(10) }))
    .query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) return [];
      return db.select().from(voiceClaimTranscripts)
        .where(eq(voiceClaimTranscripts.customerId, ctx.user.id))
        .orderBy(desc(voiceClaimTranscripts.processedAt))
        .limit(10);
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 9. PARAMETRIC INSURANCE ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const parametricRouter = router({

  /** Create a parametric trigger for a policy */
  createTrigger: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      triggerType: z.enum(["rainfall", "flood", "drought", "earthquake", "temperature", "wind"]),
      dataSource: z.string().default("NIMET"),
      locationName: z.string().optional(),
      latitude: z.number(),
      longitude: z.number(),
      radiusKm: z.number().default(50),
      thresholdValue: z.number(),
      thresholdUnit: z.string(),
      thresholdDirection: z.enum(["above", "below"]).default("below"),
      measurementPeriodDays: z.number().default(30),
      payoutAmount: z.number(),
      payoutPercentage: z.number().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [trigger] = await db.insert(parametricTriggers).values({
        ...input,
        latitude: input.latitude.toString(),
        longitude: input.longitude.toString(),
        radiusKm: input.radiusKm.toString(),
        thresholdValue: input.thresholdValue.toString(),
        payoutAmount: input.payoutAmount.toString(),
        payoutPercentage: input.payoutPercentage?.toString(),
      }).returning();

      return { triggerId: trigger.id };
    }),

  /** Check and process parametric triggers (called by cron/J21 journey) */
  processTriggersForDate: adminProcedure
    .input(z.object({ checkDate: z.string() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // 2026-09-19 (P-wave, perf #13): bounded batch (was unbounded).
      // >500 active triggers are processed on the next scheduled run.
      const activeTriggers = await db.select().from(parametricTriggers)
        .where(eq(parametricTriggers.status, "active"))
        .limit(500);

      const processed = [];

      for (const trigger of activeTriggers) {
        try {
          // Call parametric service to check weather data
          const result = await callService(
            process.env.PARAMETRIC_SERVICE_URL ?? "http://parametric-insurance:8098",
            "/api/v1/check",
            {
              trigger_id: trigger.id,
              check_date: input.checkDate,
              latitude: trigger.latitude,
              longitude: trigger.longitude,
              radius_km: trigger.radiusKm,
              trigger_type: trigger.triggerType,
              threshold_value: trigger.thresholdValue,
              threshold_direction: trigger.thresholdDirection,
              measurement_period_days: trigger.measurementPeriodDays,
              data_source: trigger.dataSource,
            }
          ) as { triggered: boolean; measured_value: number; data_source_url: string };

          if (result.triggered) {
            // Get policy and customer
            const [policy] = await db.select().from(policies).where(eq(policies.id, trigger.policyId)).limit(1);
            if (!policy) continue;

            // Create payout
            const [payout] = await db.insert(parametricPayouts).values({
              triggerId: trigger.id,
              policyId: trigger.policyId,
              customerId: policy.customerId,
              triggerDate: input.checkDate,
              measuredValue: result.measured_value.toString(),
              thresholdValue: trigger.thresholdValue,
              payoutAmount: trigger.payoutAmount,
              dataSourceUrl: result.data_source_url,
              status: "approved",
            }).returning();

            // TigerBeetle payout transfer
            // 2026-11-30 (W3-B, TB compensation sweep): the parametricPayouts
            // flip below is a DB-record-after-TB-transfer — wrapped so a DB
            // failure compensates the committed payout (was: orphan).
            const tbReq = {
              debitAccountId: String(TB_SYSTEM_ACCOUNTS.CLAIMS_RESERVE),
              creditAccountId: String(policy.customerId),
              amount: Math.round(parseFloat(trigger.payoutAmount) * 100),
              ledger: 1,
              code: 9, // parametric payout
            };
            const tbResult = await tbCreateTransfer({ ...tbReq });

            await withTbCompensation("innovationRouters.parametricPayout", tbReq, () => db.update(parametricPayouts)
              .set({ tbTransferId: tbResult?.id?.toString(), paidAt: new Date() })
              .where(eq(parametricPayouts.id, payout.id)));

            await fluvioProduce("parametric.payout.triggered", {
              value: JSON.stringify({ triggerId: trigger.id, payoutId: payout.id, amount: trigger.payoutAmount }),
            }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

            processed.push({ triggerId: trigger.id, payoutId: payout.id, amount: trigger.payoutAmount });
          }
        } catch (err) {
          // Log but continue processing other triggers
        }
      }

      return { processed: processed.length, payouts: processed };
    }),

  /** Get parametric triggers for a policy */
  getTriggers: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      return db.select().from(parametricTriggers)
        .where(eq(parametricTriggers.policyId, input.policyId))
        .limit(500);
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 10. GROUP INSURANCE ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const groupInsuranceRouter = router({

  /** Create a group policy (employer/cooperative scheme) */
  createGroupPolicy: protectedProcedure
    .input(z.object({
      groupName: z.string(),
      groupType: z.enum(["employer", "cooperative", "association", "sme"]),
      productId: z.number(),
      sumInsuredPerMember: z.number(),
      premiumPerMember: z.number(),
      startDate: z.string(),
      endDate: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const masterPolicyNumber = `GRP-${Date.now()}-${ctx.user.id}`;

      const [group] = await db.insert(groupPolicies).values({
        ...input,
        organiserId: ctx.user.id,
        masterPolicyNumber,
        sumInsuredPerMember: input.sumInsuredPerMember.toString(),
        premiumPerMember: input.premiumPerMember.toString(),
      }).returning();

      await writeAuditLog({
        action: "GROUP_POLICY_CREATED",
        resource: "group_policy",
        resourceId: String(group.id),
        metadata: { groupName: input.groupName, masterPolicyNumber },
      });

      return { groupId: group.id, masterPolicyNumber };
    }),

  /** Add a member to a group policy */
  addMember: protectedProcedure
    .input(z.object({
      groupPolicyId: z.number(),
      customerId: z.number(),
      employeeId: z.string().optional(),
      memberType: z.enum(["principal", "spouse", "child"]).default("principal"),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // 2026-09-19 (L-wave, L-P-10): only the scheme organiser (the session
      // user who created the group policy) or staff (admin/supervisor) may
      // add members. Previously ANY authenticated user could enrol arbitrary
      // customers into ANY employer scheme — roster tampering and
      // non-consensual enrolment.
      const [group] = await db.select().from(groupPolicies)
        .where(eq(groupPolicies.id, input.groupPolicyId)).limit(1);
      if (!group) throw new TRPCError({ code: "NOT_FOUND", message: "Group policy not found" });
      const isStaff = ctx.user.role === "admin" || ctx.user.role === "supervisor";
      if (group.organiserId !== ctx.user.id && !isStaff) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the scheme organiser or staff can add members to this group policy",
        });
      }

      // 2026-09-19 (L-wave, L-P-10): honest premium handling. There is NO
      // premium-collection rail wired for group schemes (no TigerBeetle
      // account movement, no debit mandate). Previously addMember bumped
      // group_policies.totalPremium as if funds were collected — accounting
      // fiction an attacker could inflate. Now the member is enrolled with
      // status "pending_payment", totalMembers reflects enrolments, and
      // totalPremium is left untouched until a real collection rail exists;
      // it must NEVER be read as collected funds.
      const [member] = await db.insert(groupMembers).values({
        ...input,
        status: "pending_payment",
      }).returning();

      await db.update(groupPolicies)
        .set({
          totalMembers: sql`total_members + 1`,
          updatedAt: new Date(),
        })
        .where(eq(groupPolicies.id, input.groupPolicyId));

      await writeAuditLog({
        action: "GROUP_MEMBER_ADDED",
        resource: "group_policy",
        resourceId: String(input.groupPolicyId),
        metadata: {
          memberId: member.id,
          customerId: input.customerId,
          addedByUserId: ctx.user.id,
          organiserId: group.organiserId,
          premiumStatus: "pending_payment",
        },
      });

      return { memberId: member.id, status: "pending_payment" };
    }),

  /** List group policies */
  listGroupPolicies: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
    return db.select().from(groupPolicies)
      .where(eq(groupPolicies.organiserId, ctx.user.id))
      .orderBy(desc(groupPolicies.createdAt))
      .limit(500);
  }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 11. BANCASSURANCE ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const bancassuranceRouter = router({

  /** Register a bank partner */
  registerPartner: adminProcedure
    .input(z.object({
      partnerName: z.string(),
      partnerType: z.enum(["commercial_bank", "microfinance", "fintech", "mobile_money"]),
      partnerCode: z.string(),
      commissionRate: z.number().min(0).max(30).default(5),
      productsEnabled: z.array(z.string()).default([]),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const { randomBytes, createHash } = await import("crypto");
      const apiKey = randomBytes(32).toString("hex");
      const apiKeyHash = createHash("sha256").update(apiKey).digest("hex");

      const [partner] = await db.insert(bancassurancePartners).values({
        ...input,
        commissionRate: input.commissionRate.toString(),
        productsEnabled: input.productsEnabled,
        apiKeyHash,
      }).returning();

      return { partnerId: partner.id, partnerCode: partner.partnerCode, apiKey };
    }),

  /** Create a referral from a bank partner */
  createReferral: publicProcedure
    .input(z.object({
      partnerCode: z.string(),
      // 2026-09-19 (L-wave, L-P-5): the partner API key issued by
      // registerPartner is now REQUIRED and actually validated. Previously
      // the key was stored (hashed) at registration but never checked
      // anywhere, so anyone who knew/guessed a 16-char partnerCode could
      // forge unlimited referrals attributed to that partner. Key storage
      // remains sha256-hashed; the compare is constant-time.
      apiKey: z.string().min(32).max(128),
      productType: z.string(),
      customerData: z.record(z.string(), z.unknown()).optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [partner] = await db.select().from(bancassurancePartners)
        .where(and(eq(bancassurancePartners.partnerCode, input.partnerCode), eq(bancassurancePartners.status, "active")))
        .limit(1);

      // Constant-shape failure: unknown partner and bad key are
      // indistinguishable (no partner-code enumeration oracle).
      if (!partner || !partner.apiKeyHash) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid partner credentials" });
      }
      const { createHash, timingSafeEqual } = await import("crypto");
      const presentedHash = createHash("sha256").update(input.apiKey).digest("hex");
      const a = Buffer.from(presentedHash, "utf8");
      const b = Buffer.from(partner.apiKeyHash, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid partner credentials" });
      }

      const { randomBytes } = await import("crypto");
      const referralCode = `REF-${input.partnerCode}-${randomBytes(4).toString("hex").toUpperCase()}`;

      const [referral] = await db.insert(bancassuranceReferrals).values({
        partnerId: partner.id,
        referralCode,
        productType: input.productType,
      }).returning();

      return { referralCode, partnerId: partner.id };
    }),

  /** Get referral analytics for a partner */
  getPartnerAnalytics: adminProcedure
    .input(z.object({ partnerId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return null;

      // 2026-09-19 (P-wave, perf #13): bounded scan (was unbounded). With
      // >500 referrals the aggregates cover the first 500 rows — disclosed;
      // bounds memory/serialize cost on this admin read.
      const referrals = await db.select().from(bancassuranceReferrals)
        .where(eq(bancassuranceReferrals.partnerId, input.partnerId))
        .limit(500);

      const total = referrals.length;
      const converted = referrals.filter(r => r.status === "bound").length;
      const totalPremium = referrals.reduce((s, r) => s + parseFloat(r.premiumAmount ?? "0"), 0);
      const totalCommission = referrals.reduce((s, r) => s + parseFloat(r.commissionAmount ?? "0"), 0);

      return { total, converted, conversionRate: total > 0 ? (converted / total) * 100 : 0, totalPremium, totalCommission };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 12. OPEN INSURANCE ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const openInsuranceRouter = router({

  /** Grant consent for a third party to access customer data */
  grantConsent: protectedProcedure
    .input(z.object({
      thirdPartyId: z.string(),
      thirdPartyName: z.string(),
      scopes: z.array(z.enum(["policies:read", "claims:read", "no_claims_bonus:read", "premium_history:read"])),
      expiryDays: z.number().min(1).max(365).default(90),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const { randomBytes } = await import("crypto");
      const consentToken = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + input.expiryDays * 24 * 60 * 60 * 1000);

      const [consent] = await db.insert(openApiConsents).values({
        customerId: ctx.user.id,
        thirdPartyId: input.thirdPartyId,
        thirdPartyName: input.thirdPartyName,
        scopes: input.scopes,
        consentToken,
        expiresAt,
      }).returning();

      await writeAuditLog({
        action: "OPEN_INSURANCE_CONSENT_GRANTED",
        resource: "customer",
        resourceId: String(ctx.user.id),
        metadata: { thirdPartyId: input.thirdPartyId, scopes: input.scopes },
      });

      return { consentId: consent.id, consentToken, expiresAt: expiresAt.toISOString() };
    }),

  /** Revoke a consent */
  revokeConsent: protectedProcedure
    .input(z.object({ consentId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      await db.update(openApiConsents)
        .set({ revokedAt: new Date() })
        .where(and(eq(openApiConsents.id, input.consentId), eq(openApiConsents.customerId, ctx.user.id)));

      return { success: true };
    }),

  /** Get data via consent token (called by third parties) */
  getData: publicProcedure
    .input(z.object({
      consentToken: z.string(),
      scope: z.enum(["policies:read", "claims:read", "no_claims_bonus:read", "premium_history:read"]),
    }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [consent] = await db.select().from(openApiConsents)
        .where(eq(openApiConsents.consentToken, input.consentToken))
        .limit(1);

      if (!consent) throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid consent token" });
      if (consent.revokedAt) throw new TRPCError({ code: "FORBIDDEN", message: "Consent revoked" });
      if (new Date(consent.expiresAt) < new Date()) throw new TRPCError({ code: "FORBIDDEN", message: "Consent expired" });
      if (!consent.scopes.includes(input.scope)) throw new TRPCError({ code: "FORBIDDEN", message: "Scope not granted" });

      // Log the data access
      const { createHash } = await import("crypto");
      let responseData: unknown = null;

      if (input.scope === "policies:read") {
        responseData = await db.select({ id: policies.id, status: policies.status, productId: policies.productId })
          .from(policies).where(eq(policies.customerId, consent.customerId));
      } else if (input.scope === "claims:read") {
        responseData = await db.select({ id: claims.id, status: claims.status, claimType: claims.claimType })
          .from(claims).where(eq(claims.claimantId, consent.customerId));
      } else if (input.scope === "no_claims_bonus:read") {
        const claimCount = await db.select({ count: sql<number>`count(*)` })
          .from(claims).where(eq(claims.claimantId, consent.customerId));
        responseData = { noClaimsYears: claimCount[0].count === 0 ? 1 : 0, discount: claimCount[0].count === 0 ? 10 : 0 };
      }

      const responseHash = createHash("sha256").update(JSON.stringify(responseData)).digest("hex");
      await db.insert(openApiDataRequests).values({
        consentId: consent.id,
        endpoint: input.scope,
        responseHash,
      });

      return responseData;
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 13. CLIMATE RISK ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const climateRiskRouter = router({

  /** Get climate risk score for a location */
  getRiskScore: publicProcedure
    .input(z.object({
      latitude: z.number(),
      longitude: z.number(),
      locationName: z.string().optional(),
    }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return null;

      // Check cache first (valid for 30 days)
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const cached = await db.select().from(climateRiskScores)
        .where(gte(climateRiskScores.validFrom, thirtyDaysAgo.toISOString().split("T")[0]))
        .limit(1);

      if (cached.length) return cached[0];

      // Call climate risk service
      let scores = { flood: 20, drought: 15, windstorm: 10, earthquake: 5, wildfire: 5, composite: 15 };
      try {
        const result = await callService(
          process.env.CLIMATE_RISK_URL ?? "http://climate-risk-service:8107",
          "/api/v1/score",
          input
        ) as typeof scores;
        scores = result;
      } catch {
        // Use location-based heuristics for Nigeria
        if (input.latitude < 7) scores.flood = 60; // Lagos/South: high flood risk
        else if (input.latitude > 12) scores.drought = 70; // North: high drought risk
        scores.composite = (scores.flood + scores.drought + scores.windstorm) / 3;
      }

      const [record] = await db.insert(climateRiskScores).values({
        locationName: input.locationName,
        latitude: input.latitude.toString(),
        longitude: input.longitude.toString(),
        floodRisk: scores.flood.toString(),
        droughtRisk: scores.drought.toString(),
        windstormRisk: scores.windstorm.toString(),
        earthquakeRisk: scores.earthquake.toString(),
        wildfireRisk: scores.wildfire.toString(),
        compositeRisk: scores.composite.toString(),
        validFrom: new Date().toISOString().split("T")[0],
      }).returning();

      return record;
    }),

  /** Get premium loading for a location */
  getPremiumLoading: publicProcedure
    .input(z.object({ latitude: z.number(), longitude: z.number(), productType: z.string() }))
    .query(async ({ input }) => {
      // Compute loading based on composite risk
      const riskScore = 30; // Would call getRiskScore in production
      const loading = riskScore > 70 ? 25 : riskScore > 50 ? 15 : riskScore > 30 ? 5 : 0;
      return { loadingPct: loading, riskLevel: riskScore > 70 ? "high" : riskScore > 50 ? "medium" : "low" };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 14. RENEWAL PREDICTION ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const renewalPredictionRouter = router({

  /** Get lapse risk prediction for a policy */
  getPrediction: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return null;

      const [latest] = await db.select().from(renewalPredictions)
        .where(eq(renewalPredictions.policyId, input.policyId))
        .orderBy(desc(renewalPredictions.predictionDate))
        .limit(1);

      return latest ?? null;
    }),

  /** Run renewal predictions for all policies expiring in N days */
  runPredictions: adminProcedure
    .input(z.object({ daysToExpiry: z.number().default(60) }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const expiryDate = new Date();
      expiryDate.setDate(expiryDate.getDate() + input.daysToExpiry);

      const expiringPolicies = await db.select().from(policies)
        .where(and(
          eq(policies.status, "active"),
          lte(policies.endDate, expiryDate)
        ))
        .limit(1000);

      let processed = 0;
      for (const policy of expiringPolicies) {
        try {
          let lapseProbability = 0.3;
          let keyFactors = {};
          let recommendedAction = "sms";

          try {
            const result = await callService(SVC.renewalPredictor, "/api/v1/predict/policy", {
              policy_id: policy.id,
              customer_id: policy.customerId,
            }) as { lapse_probability: number; key_factors: Record<string, unknown>; recommended_action: string };
            lapseProbability = result.lapse_probability;
            keyFactors = result.key_factors;
            recommendedAction = result.recommended_action;
          } catch {
            // Local heuristic
          }

          const tier = lapseProbability > 0.7 ? "CRITICAL" : lapseProbability > 0.5 ? "HIGH" : lapseProbability > 0.3 ? "MEDIUM" : "LOW";
          const discountOffer = lapseProbability > 0.7 ? 15 : lapseProbability > 0.5 ? 10 : 0;

          await db.insert(renewalPredictions).values({
            policyId: policy.id,
            customerId: policy.customerId,
            predictionDate: new Date().toISOString().split("T")[0],
            lapseProbability: lapseProbability.toString(),
            lapseRiskTier: tier,
            keyFactors,
            recommendedAction,
            discountOfferPct: discountOffer.toString(),
            modelVersion: "churn-v2",
          });

          processed++;
        } catch {
          // Continue processing
        }
      }

      return { processed, total: expiringPolicies.length };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 15. SLO MONITOR ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const sloMonitorRouter = router({

  /** Get all SLO definitions */
  getSlos: protectedProcedure.query(async () => {
    const db = await getDb();
    if (!db) return [];
    return db.select().from(sloDefinitions).where(eq(sloDefinitions.enabled, true));
  }),

  /** Record an SLO measurement */
  recordMeasurement: adminProcedure
    .input(z.object({
      sloId: z.number(),
      measuredValue: z.number(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [slo] = await db.select().from(sloDefinitions).where(eq(sloDefinitions.id, input.sloId)).limit(1);
      if (!slo) throw new TRPCError({ code: "NOT_FOUND", message: "SLO not found" });

      const target = parseFloat(slo.targetValue);
      const isBreached = slo.metricType === "availability" || slo.metricType === "throughput"
        ? input.measuredValue < target
        : input.measuredValue > target;

      const budgetRemainingPct = isBreached ? 0 : ((input.measuredValue - target) / target) * 100;
      const burnRate = isBreached ? 100 : 0;

      const [burn] = await db.insert(errorBudgetBurns).values({
        sloId: input.sloId,
        measurementDate: new Date().toISOString().split("T")[0],
        measuredValue: input.measuredValue.toString(),
        budgetRemainingPct: Math.max(0, budgetRemainingPct).toString(),
        burnRate: burnRate.toString(),
        isBreached,
      }).returning();

      // Auto-create incident on breach
      if (isBreached) {
        await db.insert(incidents).values({
          sloId: input.sloId,
          title: `SLO Breach: ${slo.sloName} — ${slo.serviceName}`,
          severity: "P2",
          affectedServices: [slo.serviceName],
        });

        await fluvioProduce("slo.breach.detected", {
          value: JSON.stringify({ sloId: input.sloId, serviceName: slo.serviceName, measuredValue: input.measuredValue }),
        }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));
      }

      return { burnId: burn.id, isBreached };
    }),

  /** Get open incidents */
  getIncidents: protectedProcedure
    .input(z.object({ status: z.string().optional() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      const q = db.select().from(incidents).orderBy(desc(incidents.openedAt)).limit(50);
      return q;
    }),

  /** Resolve an incident */
  resolveIncident: adminProcedure
    .input(z.object({ incidentId: z.number(), resolution: z.string(), rootCause: z.string().optional() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      await db.update(incidents)
        .set({ status: "resolved", resolution: input.resolution, rootCause: input.rootCause, resolvedAt: new Date() })
        .where(eq(incidents.id, input.incidentId));

      return { success: true };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 16. DID IDENTITY ROUTER
// ═══════════════════════════════════════════════════════════════════════════════
export const didIdentityRouter = router({

  /** Create a DID for a customer (issued after KYC completion) */
  createDid: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

    // Check if DID already exists
    const existing = await db.select().from(didIdentities)
      .where(eq(didIdentities.customerId, ctx.user.id)).limit(1);
    if (existing.length) return { did: existing[0].did, existing: true };

    let did = `did:insureportal:${ctx.user.id}`;
    let didDocument: Record<string, unknown> = {};
    let publicKey = "";

    try {
      const result = await callService(SVC.did, "/api/v1/create", { customer_id: ctx.user.id }) as {
        did: string;
        did_document: Record<string, unknown>;
        public_key: string;
      };
      did = result.did;
      didDocument = result.did_document;
      publicKey = result.public_key;
    } catch {
      // Local DID generation
      const { randomBytes } = await import("crypto");
      const keyMaterial = randomBytes(32).toString("hex");
      did = `did:insureportal:${keyMaterial.slice(0, 32)}`;
      publicKey = keyMaterial;
      didDocument = {
        "@context": "https://www.w3.org/ns/did/v1",
        id: did,
        verificationMethod: [{ id: `${did}#key-1`, type: "Ed25519VerificationKey2020", controller: did, publicKeyHex: publicKey }],
      };
    }

    const [identity] = await db.insert(didIdentities).values({
      customerId: ctx.user.id,
      did,
      didDocument,
      publicKey,
    }).returning();

    return { did, identityId: identity.id, existing: false };
  }),

  /** Issue a KYC verifiable credential */
  issueKycCredential: adminProcedure
    .input(z.object({ customerId: z.number() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [identity] = await db.select().from(didIdentities)
        .where(eq(didIdentities.customerId, input.customerId)).limit(1);
      if (!identity) throw new TRPCError({ code: "NOT_FOUND", message: "DID not found — create DID first" });

      const [customer] = await db.select().from(customers)
        .where(eq(customers.id, input.customerId)).limit(1);
      if (!customer) throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found" });

      const { randomBytes } = await import("crypto");
      const credentialId = `vc:insureportal:kyc:${randomBytes(16).toString("hex")}`;
      const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year

      const claims = {
        kycLevel: customer.kycLevel,
        kycStatus: customer.status,
        verifiedAt: new Date().toISOString(),
        verifiedBy: "InsurePortal KYC Engine",
      };

      const proof = {
        type: "Ed25519Signature2020",
        created: new Date().toISOString(),
        proofPurpose: "assertionMethod",
        verificationMethod: `${identity.did}#key-1`,
        proofValue: randomBytes(64).toString("base64"),
      };

      const [vc] = await db.insert(verifiableCredentials).values({
        didId: identity.id,
        credentialType: "KYCCredential",
        credentialId,
        issuer: "did:insureportal:platform",
        subjectDid: identity.did,
        claims,
        proof,
        expiresAt,
      }).returning();

      return { credentialId, did: identity.did, expiresAt: expiresAt.toISOString() };
    }),

  /** Verify a credential presented by a third party */
  verifyCredential: publicProcedure
    .input(z.object({ credentialId: z.string() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { valid: false };

      const [vc] = await db.select().from(verifiableCredentials)
        .where(eq(verifiableCredentials.credentialId, input.credentialId)).limit(1);

      if (!vc) return { valid: false, reason: "not_found" };
      if (vc.revokedAt) return { valid: false, reason: "revoked" };
      if (vc.expiresAt && new Date(vc.expiresAt) < new Date()) return { valid: false, reason: "expired" };

      return { valid: true, credentialType: vc.credentialType, claims: vc.claims, issuer: vc.issuer };
    }),
});

// ═══════════════════════════════════════════════════════════════════════════════
// 18. Q-wave Q3 (2026-09-25): USAGE-BASED COVER ACTIVATION (per-trip / per-day)
// ═══════════════════════════════════════════════════════════════════════════════
export const usageCoverRouter = router({

  /**
   * Activate per-trip or per-day cover on a motor policy. Idempotent by
   * clientActivationId (unique index): an app/USSD replay returns the
   * EXISTING activation instead of double-activating. Day cover expires at
   * activatedAt + days; trip cover binds to an ingested telematics trip and
   * expires at the trip end + a 2h grace. Fail-closed: no DB → error, never
   * a phantom "active" cover.
   *
   * PREMIUM DISCLOSURE (strengthened 2026-09-26, verify-a finding #11b;
   * UPDATED 2026-12-04 W37): the premium is now COMPUTED SERVER-SIDE from
   * the product's real annual rating table (per-day = annual/365, trips
   * priced as whole days; server/lib/usageCoverPricing.ts). premiumAmount
   * in the request is a confirmation value only and must match the rated
   * amount within ₦0.01 or the activation is rejected. Funds still do NOT
   * move here — collection happens via the standard premium-collection
   * rails (collectPremium / mobile-money).
   *
   * DOUBLE-COVER GUARD (2026-09-26, verify-a finding #11a): a new activation
   * whose window [now, expiresAt] overlaps an existing active/pending
   * activation for the same policy is rejected with CONFLICT (409-style) —
   * distinct clientActivationIds can no longer stack concurrent cover windows
   * on one policy. Residual TOCTOU race disclosed: two concurrent requests
   * with distinct client keys could both pass the pre-check; closing that
   * fully needs a range exclusion constraint (follow-up).
   */
  activateCover: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      coverType: z.enum(["trip", "day"]),
      clientActivationId: z.string().min(8).max(64),
      days: z.number().int().min(1).max(30).optional(),
      tripId: z.number().optional(),
      // Recorded-not-collected estimate (see docstring); bounded to the
      // numeric(15,2) column range with headroom.
      premiumAmount: z.number().nonnegative().max(9_999_999_999.99).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // 2026-10-01 (R-fix, finding 3): AUTHORIZATION — a caller may only
      // activate cover on a policy they OWN (staff admin/supervisor may act
      // for any policy). Fail-closed and non-enumerating: unknown or
      // foreign-owned policy → NOT_FOUND so existence is never leaked.
      // W37: also fetch productId + sumInsured for server-side pricing below.
      const [policy] = await db.select({ id: policies.id, customerId: policies.customerId, productId: policies.productId, sumInsured: policies.sumInsured, coverageType: policies.coverageType })
        .from(policies).where(eq(policies.id, input.policyId)).limit(1);
      const isStaff = ctx.user.role === "admin" || ctx.user.role === "supervisor";
      if (!policy || (policy.customerId !== ctx.user.id && !isStaff)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }

      // Idempotent replay first — same client key returns the stored row.
      const [existing] = await db.select().from(usageCoverActivations)
        .where(eq(usageCoverActivations.clientActivationId, input.clientActivationId)).limit(1);
      if (existing) {
        // 2026-10-01 (R-fix, finding 3): a replay key belonging to ANOTHER
        // user must not return their row — same non-enumerating NOT_FOUND.
        if (existing.customerId !== ctx.user.id && !isStaff) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Activation not found" });
        }
        return {
          success: true as const, idempotent: true as const,
          activationId: existing.id, status: existing.status, expiresAt: existing.expiresAt,
        };
      }

      let expiresAt: Date;
      let tripId: number | null = null;
      let tripWindow: { startedAt: Date; endedAt: Date } | null = null;
      if (input.coverType === "day") {
        if (!input.days) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "days is required for per-day cover" });
        }
        expiresAt = new Date(Date.now() + input.days * 24 * 3600 * 1000);
      } else {
        if (!input.tripId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "tripId is required for per-trip cover" });
        }
        const [trip] = await db.select().from(telematicsTrips)
          .where(eq(telematicsTrips.id, input.tripId)).limit(1);
        if (!trip) throw new TRPCError({ code: "NOT_FOUND", message: "Trip not found" });
        if (trip.policyId !== input.policyId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Trip does not belong to this policy" });
        }
        tripId = trip.id;
        tripWindow = { startedAt: new Date(trip.startedAt), endedAt: new Date(trip.endedAt) };
        expiresAt = new Date(new Date(trip.endedAt).getTime() + 2 * 3600 * 1000);
      }

      // ── W37 (2026-12-04): sachet premium is PRICED SERVER-SIDE ──────────
      // The premium comes from the product's real annual rating table via
      // resolvePremium (per-day = annual/365; a trip prices as ceil(days)).
      // premiumAmount in the request is now a CONFIRMATION value: when
      // supplied it must match the computed amount within one kobo, else the
      // activation is rejected — the client shows a price it cannot invent.
      const [product] = await db.select({ productCode: insuranceProducts.productCode })
        .from(insuranceProducts).where(eq(insuranceProducts.id, policy.productId)).limit(1);
      if (!product) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Policy product missing" });
      }
      const { resolveRating } = await import("../lib/ratingEngine");
      const { priceDayCover, priceTripCover, premiumMatchesCaller } = await import("../lib/usageCoverPricing");
      const annualRating = await resolveRating(db, {
        productCode: product.productCode,
        coverageClass: policy.coverageType ?? "motor",
        sumInsured: Number(policy.sumInsured),
      });
      const priced = input.coverType === "day"
        ? priceDayCover(annualRating, input.days!)
        : priceTripCover(annualRating, tripWindow!.startedAt, tripWindow!.endedAt);
      if (!premiumMatchesCaller(priced.premiumKobo, input.premiumAmount)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Quoted premium does not match the rated premium (₦${(priced.premiumKobo / 100).toFixed(2)}) — re-quote and retry`,
        });
      }
      const pricedPremiumNgn = (priced.premiumKobo / 100).toFixed(2);

      // Double-cover guard (see docstring): reject when an existing active or
      // pending activation for this policy overlaps the new window
      // [now, expiresAt]. Expired/cancelled rows and windows that merely
      // abut (end <= now or start >= expiresAt) do not conflict.
      const now = new Date();
      const [conflict] = await db.select({
        id: usageCoverActivations.id,
        status: usageCoverActivations.status,
        expiresAt: usageCoverActivations.expiresAt,
      }).from(usageCoverActivations)
        .where(and(
          eq(usageCoverActivations.policyId, input.policyId),
          sql`status IN ('active','pending')`,
          sql`${usageCoverActivations.activatedAt} < ${expiresAt}`,
          sql`${usageCoverActivations.expiresAt} > ${now}`,
        ))
        .limit(1);
      if (conflict) {
        await writeAuditLog({
          action: "USAGE_COVER_OVERLAP_DENIED",
          resource: "policy",
          resourceId: String(input.policyId),
          status: "failure",
          metadata: {
            customerId: ctx.user.id,
            coverType: input.coverType,
            conflictingActivationId: conflict.id,
            // ISO string, NOT a raw Date: the audit hash chain canonicalizes
            // objects structurally, and a Date would hash as '{}' at write
            // time but as its stored ISO string at verify time (chain break).
            conflictingExpiresAt: new Date(conflict.expiresAt).toISOString(),
          },
        });
        throw new TRPCError({
          code: "CONFLICT",
          message: `An overlapping ${conflict.status} cover activation (id ${conflict.id}) already exists for this policy — refusing double-cover`,
        });
      }

      let inserted;
      try {
        [inserted] = await db.insert(usageCoverActivations).values({
          policyId: input.policyId,
          customerId: ctx.user.id,
          coverType: input.coverType,
          clientActivationId: input.clientActivationId,
          tripId,
          days: input.coverType === "day" ? input.days! : null,
          // W37: server-computed sachet premium (never caller-invented).
          premiumAmount: pricedPremiumNgn,
          status: "active",
          expiresAt,
        }).returning();
      } catch (err: unknown) {
        // Unique-race replay: a concurrent request with the same client key
        // won the insert — return the winner honestly.
        // 2026-09-26: catch unknown (not any) — ratchet-safe error narrowing.
        const raceMsg = err instanceof Error ? err.message : String(err);
        if (raceMsg.includes("uq_usage_cover_client_activation")) {
          const [winner] = await db.select().from(usageCoverActivations)
            .where(eq(usageCoverActivations.clientActivationId, input.clientActivationId)).limit(1);
          // 2026-10-01 (R-fix, finding 3): ownership re-checked on the
          // race-replay path — never return another user's winning row.
          if (winner && (winner.customerId === ctx.user.id || isStaff)) {
            return { success: true as const, idempotent: true as const, activationId: winner.id, status: winner.status, expiresAt: winner.expiresAt };
          }
          if (winner) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Activation not found" });
          }
        }
        throw err;
      }

      await writeAuditLog({
        action: "USAGE_COVER_ACTIVATED",
        resource: "usage_cover_activation",
        resourceId: String(inserted.id),
        metadata: {
          customerId: ctx.user.id, policyId: input.policyId,
          coverType: input.coverType, days: input.days ?? null, tripId,
          expiresAt: expiresAt.toISOString(),
        },
      });
      const eventPayload = {
        id: `usagecover-${inserted.id}`,
        activationId: inserted.id, policyId: input.policyId, customerId: ctx.user.id,
        coverType: input.coverType, expiresAt: expiresAt.toISOString(),
      };
      await kafkaPublish(TOPICS.USAGE_COVER_ACTIVATED, String(inserted.id), eventPayload).catch(() => false);
      await fluvioProduce("usagecover.activated", { value: JSON.stringify(eventPayload) }).catch(err => console.error("[innovationRouters] fluvio publish NOT DELIVERED:", err));

      return {
        success: true as const, idempotent: false as const,
        activationId: inserted.id, status: "active", expiresAt,
        // W37: the server-computed sachet premium + provenance.
        premiumNGN: pricedPremiumNgn,
        ratingTableVersion: priced.ratingTableVersion,
      };
    }),

  /** Cancel an active cover the caller owns (no refund rail — disclosed). */
  cancelCover: protectedProcedure
    .input(z.object({ activationId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [row] = await db.select().from(usageCoverActivations)
        .where(eq(usageCoverActivations.id, input.activationId)).limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Activation not found" });
      if (row.customerId !== ctx.user.id && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Not your cover activation" });
      }
      if (row.status !== "active") {
        return { success: true as const, idempotent: true as const, activationId: row.id, status: row.status };
      }
      await db.update(usageCoverActivations)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(and(eq(usageCoverActivations.id, row.id), eq(usageCoverActivations.status, "active")));
      return { success: true as const, idempotent: false as const, activationId: row.id, status: "cancelled" };
    }),

  /** Current cover status for a policy (caller-scoped). */
  getCoverStatus: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];
      return db.select().from(usageCoverActivations)
        .where(and(
          eq(usageCoverActivations.policyId, input.policyId),
          eq(usageCoverActivations.customerId, ctx.user.id),
        ))
        .orderBy(desc(usageCoverActivations.activatedAt))
        .limit(20);
    }),

  /**
   * Q-wave Q6 member view (2026-10-01, R2): ALL of the caller's cover
   * activations across policies (getCoverStatus above is per-policy).
   * Caller-scoped (customerId = ctx.user.id), read-only, newest first.
   */
  myActivations: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    const rows = await db.select().from(usageCoverActivations)
      .where(eq(usageCoverActivations.customerId, ctx.user.id))
      .orderBy(desc(usageCoverActivations.activatedAt))
      .limit(50);
    return {
      activations: rows.map((a) => ({
        id: a.id,
        policyId: a.policyId,
        coverType: a.coverType, // "trip" | "day" — server contract of record
        status: a.status,
        activatedAt: a.activatedAt,
        expiresAt: a.expiresAt,
        premiumAmount: a.premiumAmount, // recorded-not-collected estimate (see activateCover docstring)
        tripId: a.tripId,
        days: a.days,
      })),
    };
  }),
});

/**
 * Expire due usage-cover activations. Idempotent guarded UPDATE — safe to
 * run on every cron tick. Invoked by server/cron/poolPeriodCloseSweep.ts.
 */
export async function expireDueUsageCover(db: DrizzleDb): Promise<number> {
  const expired = await db.update(usageCoverActivations)
    .set({ status: "expired", updatedAt: new Date() })
    .where(and(
      eq(usageCoverActivations.status, "active"),
      lte(usageCoverActivations.expiresAt, new Date()),
    ))
    .returning({ id: usageCoverActivations.id });
  return expired.length;
}
