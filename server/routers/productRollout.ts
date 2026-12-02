/**
 * productRollout.ts — W10-A (2026-12-01) Product Rollout Governance.
 *
 * Governs the introduction of ANY new insurance product through a
 * draft→filing→pilot→active→suspended→retired state machine with:
 *   - evidence checklist per productType (seeded at initiateRollout);
 *   - fail-closed state-transition gates with SPECIFIC missing-item errors;
 *   - pilot guardrails (max policies + max sum-insured in exact kobo) enforced
 *     at bind time (see insuranceWorkflows.ts bind gate, W10-A dated comment);
 *   - activateGA requires a pilot loss-ratio report (honest computation from
 *     real claims/premiums, zero claims = honest "no experience yet");
 *   - suspend/retire block NEW binds only — existing policies untouched
 *     (dated comment, fail-closed).
 *
 * All write procedures are adminProcedure-gated; read procedures are
 * protectedProcedure (staff visibility). Tenant scoping is caller-mapped
 * (W8-C G1 convention).
 */
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, gte, lte, sum } from "drizzle-orm";
import { z } from "zod";

import {
  auditLog,
  claims,
  insuranceProducts,
  policies,
} from "../../drizzle/schema";
import { premiums } from "../../drizzle/schema.additions";
import {
  productRolloutChecklist,
  productRolloutEvents,
  productRolloutStates,
} from "../../drizzle/schema.w10a";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { enqueueOutboxEventBestEffort } from "../lib/outboxEmit";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

function requireDb(db: Db | null): Db {
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return db;
}

/** Valid rollout states (ordered lifecycle). */
const ROLLOUT_STATES = ["draft", "filing", "pilot", "active", "suspended", "retired"] as const;
type RolloutState = (typeof ROLLOUT_STATES)[number];

/** Legal transitions: from → to[]. Anything not listed is illegal. */
const LEGAL_TRANSITIONS: Record<RolloutState, readonly RolloutState[]> = {
  draft: ["filing"],
  filing: ["pilot", "suspended"],
  pilot: ["active", "suspended"],
  active: ["suspended", "retired"],
  suspended: ["active", "retired"],
  retired: [],
};

/** Checklist items seeded per productType at initiateRollout. */
const CHECKLIST_SEED: Record<string, { itemKey: string; label: string; requiredForStates: string }[]> = {
  motor: [
    { itemKey: "rate_table", label: "Actuarial rate table filed", requiredForStates: "filing" },
    { itemKey: "uw_rules", label: "Underwriting rules documented", requiredForStates: "filing" },
    { itemKey: "exposure_limits", label: "Exposure limits defined", requiredForStates: "filing" },
    { itemKey: "naicom_filing", label: "NAICOM filing reference", requiredForStates: "filing" },
    { itemKey: "pilot_plan", label: "Pilot rollout plan approved", requiredForStates: "pilot" },
    { itemKey: "loss_ratio_report", label: "Pilot loss-ratio report generated", requiredForStates: "active" },
  ],
  health: [
    { itemKey: "rate_table", label: "Actuarial rate table filed", requiredForStates: "filing" },
    { itemKey: "uw_rules", label: "Underwriting rules documented", requiredForStates: "filing" },
    { itemKey: "exposure_limits", label: "Exposure limits defined", requiredForStates: "filing" },
    { itemKey: "naicom_filing", label: "NAICOM filing reference", requiredForStates: "filing" },
    { itemKey: "pilot_plan", label: "Pilot rollout plan approved", requiredForStates: "pilot" },
    { itemKey: "loss_ratio_report", label: "Pilot loss-ratio report generated", requiredForStates: "active" },
  ],
  life: [
    { itemKey: "rate_table", label: "Actuarial rate table filed", requiredForStates: "filing" },
    { itemKey: "uw_rules", label: "Underwriting rules documented", requiredForStates: "filing" },
    { itemKey: "exposure_limits", label: "Exposure limits defined", requiredForStates: "filing" },
    { itemKey: "naicom_filing", label: "NAICOM filing reference", requiredForStates: "filing" },
    { itemKey: "pilot_plan", label: "Pilot rollout plan approved", requiredForStates: "pilot" },
    { itemKey: "loss_ratio_report", label: "Pilot loss-ratio report generated", requiredForStates: "active" },
  ],
  property: [
    { itemKey: "rate_table", label: "Actuarial rate table filed", requiredForStates: "filing" },
    { itemKey: "uw_rules", label: "Underwriting rules documented", requiredForStates: "filing" },
    { itemKey: "exposure_limits", label: "Exposure limits defined", requiredForStates: "filing" },
    { itemKey: "naicom_filing", label: "NAICOM filing reference", requiredForStates: "filing" },
    { itemKey: "pilot_plan", label: "Pilot rollout plan approved", requiredForStates: "pilot" },
    { itemKey: "loss_ratio_report", label: "Pilot loss-ratio report generated", requiredForStates: "active" },
  ],
  cyber: [
    { itemKey: "rate_table", label: "Actuarial rate table filed", requiredForStates: "filing" },
    { itemKey: "uw_rules", label: "Underwriting rules documented", requiredForStates: "filing" },
    { itemKey: "exposure_limits", label: "Exposure limits defined", requiredForStates: "filing" },
    { itemKey: "naicom_filing", label: "NAICOM filing reference", requiredForStates: "filing" },
    { itemKey: "pilot_plan", label: "Pilot rollout plan approved", requiredForStates: "pilot" },
    { itemKey: "loss_ratio_report", label: "Pilot loss-ratio report generated", requiredForStates: "active" },
    { itemKey: "security_posture_q", label: "Security-posture questionnaire validated", requiredForStates: "filing" },
  ],
  micro: [
    { itemKey: "rate_table", label: "Actuarial rate table filed", requiredForStates: "filing" },
    { itemKey: "uw_rules", label: "Underwriting rules documented", requiredForStates: "filing" },
    { itemKey: "naicom_filing", label: "NAICOM filing reference", requiredForStates: "filing" },
    { itemKey: "pilot_plan", label: "Pilot rollout plan approved", requiredForStates: "pilot" },
    { itemKey: "loss_ratio_report", label: "Pilot loss-ratio report generated", requiredForStates: "active" },
  ],
};

/** Convenience: current state row for a product (null = never initiated). */
async function currentState(db: Db, productId: number) {
  const [row] = await db
    .select()
    .from(productRolloutStates)
    .where(eq(productRolloutStates.productId, productId))
    .limit(1);
  return row ?? null;
}

/** Convenience: checklist for a product. */
async function productChecklist(db: Db, productId: number) {
  return db
    .select()
    .from(productRolloutChecklist)
    .where(eq(productRolloutChecklist.productId, productId))
    .orderBy(productRolloutChecklist.itemKey);
}

/** Append an event to the state log. */
async function appendEvent(
  db: Db,
  productId: number,
  fromState: string,
  toState: string,
  changedBy: number | undefined,
  reason: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  await db.insert(productRolloutEvents).values({
    productId,
    fromState,
    toState,
    changedBy: changedBy ?? null,
    reason,
    metadata: metadata ?? null,
  });
}

/** Non-blocking audit helper. */
async function emitAudit(
  db: Db,
  action: string,
  resourceId: string | number,
  userId: number | undefined,
  details: Record<string, unknown>
): Promise<void> {
  try {
    await db.insert(auditLog).values({
      action,
      resource: "product_rollout",
      resourceId: String(resourceId),
      agentId: userId ?? null,
      metadata: { ...details, userId: userId ?? null },
      createdAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[product-rollout-audit-LOUD] audit_log insert FAILED for ${action}: ` +
        `${e instanceof Error ? e.message : String(e)}`
    );
  }
}

/**
 * Honest pilot loss-ratio computation from REAL claims/premiums.
 * Zero claims → ratio 0 (honest "no claims yet", not fabricated).
 * Zero premium → PRECONDITION_FAILED (no data ≠ zero ratio).
 */
async function computePilotLossRatio(
  db: Db,
  productId: number,
  periodStart: Date,
  periodEnd: Date
): Promise<{ ratio: number; earnedPremiumKobo: number; claimsPaidKobo: number; policyCount: number }> {
  const [premiumAgg] = await db
    .select({ total: sum(premiums.amount), count: count(premiums.id) })
    .from(premiums)
    .innerJoin(policies, eq(premiums.policyId, policies.id))
    .where(
      and(
        eq(policies.productId, productId),
        eq(premiums.status, "paid"),
        gte(premiums.paidDate, periodStart),
        lte(premiums.paidDate, periodEnd)
      )
    );
  const earnedPremiumKobo = Number(premiumAgg?.total ?? 0);
  const premiumRowCount = Number(premiumAgg?.count ?? 0);
  if (premiumRowCount === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "PILOT_NO_DATA: the pilot period has zero paid premium rows — " +
        "no experience exists yet to compute a loss ratio. Wait for premium inflow or extend the pilot.",
    });
  }
  const [claimAgg] = await db
    .select({ total: sum(claims.paidAmount), count: count(claims.id) })
    .from(claims)
    .innerJoin(policies, eq(claims.policyId, policies.id))
    .where(
      and(
        eq(policies.productId, productId),
        eq(claims.status, "paid"),
        gte(claims.settlementDate, periodStart),
        lte(claims.settlementDate, periodEnd)
      )
    );
  const claimsPaidKobo = Number(claimAgg?.total ?? 0);
  const ratio = earnedPremiumKobo > 0 ? claimsPaidKobo / earnedPremiumKobo : 0;
  const [pc] = await db
    .select({ cnt: count(policies.id) })
    .from(policies)
    .where(and(eq(policies.productId, productId), eq(policies.status, "bound")));
  return { ratio, earnedPremiumKobo, claimsPaidKobo, policyCount: Number(pc?.cnt ?? 0) };
}

// ─── Router ──────────────────────────────────────────────────────────────────

export const productRolloutRouter = router({
  /** List products with their current rollout state (staff visibility). */
  list: protectedProcedure
    .input(
      z.object({
        state: z.enum(ROLLOUT_STATES).optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input }) => {
      const db = requireDb(await getDb());
      const conditions = input.state ? eq(productRolloutStates.state, input.state) : undefined;
      return db
        .select({
          state: productRolloutStates,
          product: insuranceProducts,
        })
        .from(productRolloutStates)
        .innerJoin(insuranceProducts, eq(productRolloutStates.productId, insuranceProducts.id))
        .where(conditions)
        .orderBy(desc(productRolloutStates.updatedAt))
        .limit(input.limit)
        .offset(input.offset);
    }),

  /** Initiate rollout: create draft + checklist items per productType. */
  initiateRollout: adminProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        reason: z.string().min(5).max(1000),
        pilotMaxPolicies: z.number().int().positive().optional(),
        pilotMaxSumInsuredKobo: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;

      const [product] = await db
        .select()
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, input.productId))
        .limit(1);
      if (!product) throw new TRPCError({ code: "NOT_FOUND", message: `Product ${input.productId} not found` });

      const existing = await currentState(db, input.productId);
      if (existing) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Product ${input.productId} already has a rollout record (state: ${existing.state})`,
        });
      }

      const [stateRow] = await db
        .insert(productRolloutStates)
        .values({
          productId: input.productId,
          state: "draft",
          stateChangedBy: userId ?? null,
          reason: input.reason,
          pilotMaxPolicies: input.pilotMaxPolicies ?? null,
          pilotMaxSumInsuredKobo: input.pilotMaxSumInsuredKobo != null ? String(input.pilotMaxSumInsuredKobo) : null,
        })
        .returning();

      // Seed checklist per productType (default to generic motor set if unknown).
      const items = CHECKLIST_SEED[product.coverageType] ?? CHECKLIST_SEED.motor;
      if (items.length > 0) {
        await db.insert(productRolloutChecklist).values(
          items.map((it) => ({
            productId: input.productId,
            itemKey: it.itemKey,
            label: it.label,
            satisfied: false,
            requiredForStates: it.requiredForStates,
          }))
        );
      }

      await appendEvent(db, input.productId, "(none)", "draft", userId, input.reason);
      await emitAudit(db, "product_rollout.initiated", input.productId, userId, { state: "draft" });
      return { state: stateRow, checklist: await productChecklist(db, input.productId) };
    }),

  /** Submit for filing: checklist items for 'filing' must be satisfied. */
  submitForFiling: adminProcedure
    .input(z.object({ productId: z.number().int().positive(), reason: z.string().min(5).max(1000) }))
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const stateRow = await currentState(db, input.productId);
      if (!stateRow || stateRow.state !== "draft") {
        throw new TRPCError({ code: "CONFLICT", message: `Product must be in 'draft' to submit for filing (current: ${stateRow?.state ?? "none"})` });
      }
      const checklist = await productChecklist(db, input.productId);
      const missing = checklist.filter(
        (c) => c.requiredForStates.includes("filing") && !c.satisfied
      );
      if (missing.length > 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            `FILING_CHECKLIST_INCOMPLETE: ${missing.length} required item(s) not satisfied — ` +
            missing.map((m) => `${m.itemKey} (${m.label})`).join(", ") +
            `. Satisfy all checklist items before filing.`,
        });
      }
      const [updated] = await db
        .update(productRolloutStates)
        .set({ state: "filing", stateChangedBy: userId ?? null, reason: input.reason, updatedAt: new Date() })
        .where(eq(productRolloutStates.id, stateRow.id))
        .returning();
      await appendEvent(db, input.productId, "draft", "filing", userId, input.reason);
      await emitAudit(db, "product_rollout.filing", input.productId, userId, { state: "filing" });
      return updated;
    }),

  /** Approve pilot: admin gate; product becomes bindable under pilot caps. */
  approvePilot: adminProcedure
    .input(z.object({ productId: z.number().int().positive(), reason: z.string().min(5).max(1000) }))
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const stateRow = await currentState(db, input.productId);
      if (!stateRow || stateRow.state !== "filing") {
        throw new TRPCError({ code: "CONFLICT", message: `Product must be in 'filing' to approve pilot (current: ${stateRow?.state ?? "none"})` });
      }
      const [updated] = await db
        .update(productRolloutStates)
        .set({ state: "pilot", stateChangedBy: userId ?? null, reason: input.reason, updatedAt: new Date() })
        .where(eq(productRolloutStates.id, stateRow.id))
        .returning();
      await appendEvent(db, input.productId, "filing", "pilot", userId, input.reason);
      await emitAudit(db, "product_rollout.pilot", input.productId, userId, { state: "pilot" });
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(input.productId),
        aggregateType: "product_rollout",
        eventType: "ProductRolloutPilotApproved",
        topic: "insure.product_rollout.pilot_approved",
        payload: {
          productId: input.productId,
          previousState: "filing",
        },
      }); // (W13 2026-12-02)
      return updated;
    }),

  /**
   * Activate GA (general availability): requires pilot loss-ratio report.
   * Honest computation from real claims/premiums in the pilot period.
   * Zero claims → ratio 0 (honest "no claims yet"); zero premium →
   * PRECONDITION_FAILED (no data ≠ zero ratio).
   */
  activateGA: adminProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        reason: z.string().min(5).max(1000),
        periodStart: z.coerce.date(),
        periodEnd: z.coerce.date(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const stateRow = await currentState(db, input.productId);
      if (!stateRow || stateRow.state !== "pilot") {
        throw new TRPCError({ code: "CONFLICT", message: `Product must be in 'pilot' to activate GA (current: ${stateRow?.state ?? "none"})` });
      }
      const checklist = await productChecklist(db, input.productId);
      const lrItem = checklist.find((c) => c.itemKey === "loss_ratio_report");
      if (!lrItem || !lrItem.satisfied) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "ACTIVATE_CHECKLIST: loss_ratio_report checklist item must be satisfied before GA activation",
        });
      }
      const lr = await computePilotLossRatio(db, input.productId, input.periodStart, input.periodEnd);
      const [updated] = await db
        .update(productRolloutStates)
        .set({
          state: "active",
          stateChangedBy: userId ?? null,
          reason: input.reason,
          pilotLossRatioReportId: lrItem.evidenceRef ? Number(lrItem.evidenceRef) || null : null,
          updatedAt: new Date(),
        })
        .where(eq(productRolloutStates.id, stateRow.id))
        .returning();
      await appendEvent(db, input.productId, "pilot", "active", userId, input.reason, {
        lossRatio: lr.ratio,
        earnedPremiumKobo: lr.earnedPremiumKobo,
        claimsPaidKobo: lr.claimsPaidKobo,
        policyCount: lr.policyCount,
      });
      await emitAudit(db, "product_rollout.active", input.productId, userId, {
        state: "active",
        lossRatio: lr.ratio,
        policyCount: lr.policyCount,
      });
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(input.productId),
        aggregateType: "product_rollout",
        eventType: "ProductRolloutActivated",
        topic: "insure.product_rollout.activated",
        payload: {
          productId: input.productId,
          previousState: "pilot",
          lossRatio: lr.ratio,
          earnedPremiumKobo: lr.earnedPremiumKobo,
          claimsPaidKobo: lr.claimsPaidKobo,
          policyCount: lr.policyCount,
        },
      }); // (W13 2026-12-02)
      return { state: updated, lossRatio: lr };
    }),

  /** Suspend: blocks NEW binds; existing policies untouched (fail-closed). */
  suspend: adminProcedure
    .input(z.object({ productId: z.number().int().positive(), reason: z.string().min(5).max(1000) }))
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const stateRow = await currentState(db, input.productId);
      if (!stateRow || !LEGAL_TRANSITIONS[stateRow.state as RolloutState].includes("suspended")) {
        throw new TRPCError({ code: "CONFLICT", message: `Illegal transition to suspended from ${stateRow?.state ?? "none"}` });
      }
      const [updated] = await db
        .update(productRolloutStates)
        .set({ state: "suspended", stateChangedBy: userId ?? null, reason: input.reason, updatedAt: new Date() })
        .where(eq(productRolloutStates.id, stateRow.id))
        .returning();
      await appendEvent(db, input.productId, stateRow.state, "suspended", userId, input.reason);
      await emitAudit(db, "product_rollout.suspended", input.productId, userId, { state: "suspended" });
      return updated;
    }),

  /** Retire: blocks NEW binds forever; existing policies untouched. */
  retire: adminProcedure
    .input(z.object({ productId: z.number().int().positive(), reason: z.string().min(5).max(1000) }))
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const stateRow = await currentState(db, input.productId);
      if (!stateRow || !LEGAL_TRANSITIONS[stateRow.state as RolloutState].includes("retired")) {
        throw new TRPCError({ code: "CONFLICT", message: `Illegal transition to retired from ${stateRow?.state ?? "none"}` });
      }
      const [updated] = await db
        .update(productRolloutStates)
        .set({ state: "retired", stateChangedBy: userId ?? null, reason: input.reason, updatedAt: new Date() })
        .where(eq(productRolloutStates.id, stateRow.id))
        .returning();
      await appendEvent(db, input.productId, stateRow.state, "retired", userId, input.reason);
      await emitAudit(db, "product_rollout.retired", input.productId, userId, { state: "retired" });
      return updated;
    }),

  /** Satisfy a checklist item (evidence attestation). */
  satisfyChecklistItem: adminProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        itemKey: z.string().min(1).max(64),
        evidenceRef: z.string().min(1).max(256),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const [item] = await db
        .select()
        .from(productRolloutChecklist)
        .where(
          and(
            eq(productRolloutChecklist.productId, input.productId),
            eq(productRolloutChecklist.itemKey, input.itemKey)
          )
        )
        .limit(1);
      if (!item) throw new TRPCError({ code: "NOT_FOUND", message: `Checklist item ${input.itemKey} not found for product ${input.productId}` });
      const [updated] = await db
        .update(productRolloutChecklist)
        .set({ satisfied: true, evidenceRef: input.evidenceRef, satisfiedBy: userId ?? null, satisfiedAt: new Date() })
        .where(eq(productRolloutChecklist.id, item.id))
        .returning();
      await emitAudit(db, "product_rollout.checklist_satisfied", input.productId, userId, {
        itemKey: input.itemKey,
        evidenceRef: input.evidenceRef,
      });
      return updated;
    }),

  /** Read a product's rollout state + checklist + event history. */
  getByProductId: protectedProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = requireDb(await getDb());
      const stateRow = await currentState(db, input.productId);
      if (!stateRow) throw new TRPCError({ code: "NOT_FOUND", message: `No rollout record for product ${input.productId}` });
      const checklist = await productChecklist(db, input.productId);
      const events = await db
        .select()
        .from(productRolloutEvents)
        .where(eq(productRolloutEvents.productId, input.productId))
        .orderBy(desc(productRolloutEvents.createdAt));
      return { state: stateRow, checklist, events };
    }),

  /** Pilot metrics: real bound policy count + aggregate sum insured. */
  pilotMetrics: protectedProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = requireDb(await getDb());
      const stateRow = await currentState(db, input.productId);
      if (!stateRow || stateRow.state !== "pilot") {
        throw new TRPCError({ code: "CONFLICT", message: `Product ${input.productId} is not in pilot` });
      }
      const [agg] = await db
        .select({
          count: count(policies.id),
          totalSumInsuredKobo: sum(policies.sumInsured),
        })
        .from(policies)
        .where(and(eq(policies.productId, input.productId), eq(policies.status, "bound")));
      return {
        productId: input.productId,
        pilotMaxPolicies: stateRow.pilotMaxPolicies,
        pilotMaxSumInsuredKobo: stateRow.pilotMaxSumInsuredKobo != null ? Number(stateRow.pilotMaxSumInsuredKobo) : null,
        boundPolicyCount: Number(agg?.count ?? 0),
        boundTotalSumInsuredKobo: Number(agg?.totalSumInsuredKobo ?? 0),
      };
    }),
});

export type ProductRolloutRouter = typeof productRolloutRouter;
