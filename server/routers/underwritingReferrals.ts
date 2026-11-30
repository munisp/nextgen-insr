/**
 * underwritingReferrals.ts — W5-C (2026-12-01) referral queue + decision capture.
 *
 * Closes underwriting-audit.md §3 (referral workflow, 2/10 — "referrals are
 * recorded but operationally a dead end"): before this router NO procedure
 * read or transitioned underwriting_applications rows in 'referred' status.
 *
 * This is the staff workbench for the referral rows the Temporal UW journey
 * (journey-activities.ts:471-483, 537-551) and the W5-A bind gate
 * (insuranceWorkflows.bindPolicy) persist:
 *   - queue / getById: underwriter-facing list + detail (with SLA age and the
 *     active per-LoB guideline pack);
 *   - decide: approve / decline / request-info with mandatory reason, actor
 *     and timestamp. APPROVAL writes status='approved' back to the SAME
 *     underwriting_applications row the W5-A bind gate reads — undecided
 *     referrals stay 'referred' and the gate fails closed;
 *   - approvals enforce the data-driven authority matrix (per-LoB × amount,
 *     maker-checker above the configured band) and the automatable guideline
 *     pack rules, and fire the auto-cession hook above treaty retention
 *     (queue + fail-loud, never blocks the approval);
 *   - every decision appends an immutable uw_referral_decisions row (actor,
 *     reason, authority tier, guideline pack version, maker/checker stage)
 *     plus the repo-standard auditLog + fluvio event trail.
 *
 * Terminal states never regress: only referred/pending/info_requested rows
 * are decidable, and the status flip carries the same expected-state guard in
 * its WHERE clause (race-safe, the assessRisk pattern).
 */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { auditLog, fluvioEventLog, insuranceProducts } from "../../drizzle/schema";
import { underwritingApplications } from "../../drizzle/schema.additions";
import { uwCessionQueue, uwReferralDecisions } from "../../drizzle/schema.uw";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { processCessionQueue, triggerAutoCessionForApproval } from "../lib/autoCession";
import {
  assertDecisionAuthority,
  callerKeycloakSub,
  resolveCallerAuthority,
} from "../lib/underwritingAuthority";
import {
  evaluateApprovalAgainstPack,
  getActiveGuidelinePack,
} from "../lib/uwGuidelines";

type Ctx = { user?: { id?: number | null; role?: string | null; keycloakSub?: string | null; tenantId?: number | null } | null };

/**
 * Referral SLA: referrals unanswered after 48h are surfaced as breached on
 * the queue (ordering is always oldest-first, so the queue IS the SLA list).
 * 2026-12-01: a platform constant, not per-LoB — disclosed; per-LoB SLAs are
 * a guideline-pack extension if the business asks for them.
 */
export const REFERRAL_SLA_HOURS = 48;

/** Statuses from which a referral may be decided (terminal states never regress). */
const DECIDABLE_STATUSES = ["referred", "pending", "info_requested"] as const;

async function requireDb() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return db;
}

/** underwriting_applications.tenantId is varchar; ctx tenant is numeric.
 * Same fail-closed semantics as assertTenantOwnership, adapted to the column type. */
function assertApplicationTenant(appTenantId: string | null, ctx: Ctx): void {
  const userTenant = ctx.user?.tenantId ?? 0;
  if (userTenant === 0) return; // super-admin sees all tenants
  if (appTenantId !== null && appTenantId !== String(userTenant)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Access denied: underwriting application belongs to a different tenant.",
    });
  }
}

/**
 * 2026-12-01 (W5-C fix1, F3): audit/event emission contract. The DURABLE
 * record of every underwriting decision is the uw_referral_decisions row,
 * written inside the same transaction as the status flip — the decision can
 * never exist without it. The audit_log / fluvio_event_log rows here are a
 * best-effort MIRROR: a failure must not roll back an already-decided
 * transaction, but it must NEVER be silent (NAICOM-regulated trail). Both
 * catches therefore log loudly with the decision context.
 */
async function emitDecisionAudit(
  db: Awaited<ReturnType<typeof getDb>>,
  action: string,
  applicationId: number,
  userId: number | undefined,
  details: Record<string, unknown>
): Promise<void> {
  if (!db) return;
  try {
    await db.insert(auditLog).values({
      action,
      resource: "underwriting_application",
      resourceId: String(applicationId),
      agentId: userId ?? null,
      metadata: { ...details, userId: userId ?? null },
      createdAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[uw-audit-LOUD] audit_log insert FAILED for ${action} on underwriting application ${applicationId} ` +
        `(user ${userId ?? "unknown"}): ${e instanceof Error ? e.message : String(e)} — ` +
        `decision row in uw_referral_decisions remains the durable record`
    );
  }
  try {
    await db.insert(fluvioEventLog).values({
      topic: "underwriting-events",
      payload: { eventType: action, applicationId, ...details },
      processedAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[uw-audit-LOUD] fluvio_event_log insert FAILED for ${action} on underwriting application ${applicationId} ` +
        `(user ${userId ?? "unknown"}): ${e instanceof Error ? e.message : String(e)} — ` +
        `decision row in uw_referral_decisions remains the durable record`
    );
  }
}

export const underwritingReferralsRouter = router({
  /**
   * Referral queue — the underwriter workbench list. Gated to staff /
   * active underwriter stakeholders (fail-closed via resolveCallerAuthority).
   */
  queue: protectedProcedure
    .input(
      z.object({
        status: z.enum(["all", "referred", "pending", "info_requested"]).default("all"),
        coverageType: z.string().max(32).optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      await resolveCallerAuthority(db, ctx);
      const statuses = input.status === "all" ? [...DECIDABLE_STATUSES] : [input.status];
      const conditions = [inArray(underwritingApplications.status, statuses)];
      if (input.coverageType) {
        conditions.push(eq(insuranceProducts.coverageType, input.coverageType as typeof insuranceProducts.coverageType.enumValues[number]));
      }
      const rows = await db
        .select({
          application: underwritingApplications,
          productName: insuranceProducts.name,
          productCoverageType: insuranceProducts.coverageType,
        })
        .from(underwritingApplications)
        .leftJoin(insuranceProducts, eq(underwritingApplications.productId, insuranceProducts.id))
        .where(and(...conditions))
        .orderBy(asc(underwritingApplications.createdAt))
        .limit(input.limit)
        .offset(input.offset);
      const slaMs = REFERRAL_SLA_HOURS * 60 * 60 * 1000;
      const now = Date.now();
      return rows.map((r) => {
        const slaDueAt = new Date(r.application.createdAt.getTime() + slaMs);
        return {
          ...r.application,
          productName: r.productName,
          coverageType: r.productCoverageType,
          slaDueAt,
          slaBreached: slaDueAt.getTime() < now,
        };
      });
    }),

  /** Referral detail: application + decision history + active guideline pack + cessions. */
  getById: protectedProcedure
    .input(z.object({ applicationId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      await resolveCallerAuthority(db, ctx);
      const [app] = await db
        .select()
        .from(underwritingApplications)
        .where(eq(underwritingApplications.id, input.applicationId))
        .limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Underwriting application not found" });
      assertApplicationTenant(app.tenantId, ctx);
      const [product] = await db
        .select()
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, app.productId))
        .limit(1);
      const decisions = await db
        .select()
        .from(uwReferralDecisions)
        .where(eq(uwReferralDecisions.applicationId, app.id))
        .orderBy(desc(uwReferralDecisions.id));
      const pack = product
        ? await getActiveGuidelinePack(db, product.coverageType)
        : null;
      const cessions = await db
        .select()
        .from(uwCessionQueue)
        .where(eq(uwCessionQueue.applicationId, app.id))
        .orderBy(desc(uwCessionQueue.id));
      return {
        application: app,
        product: product ?? null,
        decisions,
        guidelinePack: pack ?? null,
        cessions,
        slaDueAt: new Date(app.createdAt.getTime() + REFERRAL_SLA_HOURS * 60 * 60 * 1000),
      };
    }),

  /**
   * Decision capture. approve/decline/info_requested with mandatory reason;
   * approvals enforce authority matrix + guideline pack + maker-checker and
   * fire the auto-cession hook.
   */
  decide: protectedProcedure
    .input(
      z.object({
        applicationId: z.number().int().positive(),
        decision: z.enum(["approved", "declined", "info_requested"]),
        reason: z.string().min(10, "a substantive reason (≥10 chars) is required for every underwriting decision").max(4000),
        finalPremium: z.number().positive().optional(),
        loadingPct: z.number().min(0).max(1000).optional(),
        conditions: z.array(z.string().max(500)).max(50).optional(),
        exclusions: z.array(z.string().max(500)).max(50).optional(),
        /** Countersigns a recorded maker decision (maker-checker bands only). */
        checkerOfDecisionId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const userId = ctx.user?.id;
      if (userId == null) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
      }
      // Fail-closed SoD identity (AB-8 convention) — every decision row
      // records the verifiable Keycloak subject of the decider.
      const callerSub = callerKeycloakSub(ctx, "decideReferral");

      const [app] = await db
        .select()
        .from(underwritingApplications)
        .where(eq(underwritingApplications.id, input.applicationId))
        .limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Underwriting application not found" });
      assertApplicationTenant(app.tenantId, ctx);
      if (!(DECIDABLE_STATUSES as readonly string[]).includes(app.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Application ${app.applicationRef} is already '${app.status}' — terminal decisions never regress`,
        });
      }

      const [product] = await db
        .select()
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, app.productId))
        .limit(1);
      const coverageType = product?.coverageType ?? null;
      const sumInsured = Number(app.sumInsured ?? NaN);

      // ── Non-approval decisions: any gated underwriter may decline or
      // request information (conservative direction); authority bands gate
      // only the acceptance of risk. ──────────────────────────────────────
      if (input.decision !== "approved") {
        const caller = await resolveCallerAuthority(db, ctx);
        // 2026-12-01 (W5-C fix1, verifier note): status flip + decision row
        // are ONE transaction — a crash between them can no longer leave a
        // decided status without its durable decision record. The
        // expected-state guard stays inside the tx (unchanged race contract:
        // exactly one winner, loser gets CONFLICT and rolls back).
        const decisionRow = await db.transaction(async (tx) => {
          const updated = await tx
            .update(underwritingApplications)
            .set({
              status: input.decision,
              underwriterId: userId,
              underwriterNotes: input.reason,
              reviewedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(underwritingApplications.id, app.id),
                inArray(underwritingApplications.status, [...DECIDABLE_STATUSES])
              )
            )
            .returning({ id: underwritingApplications.id });
          if (updated.length === 0) {
            throw new TRPCError({ code: "CONFLICT", message: "Application was decided concurrently — reload and retry" });
          }
          const [row] = await tx
            .insert(uwReferralDecisions)
            .values({
              applicationId: app.id,
              applicationRef: app.applicationRef,
              decision: input.decision,
              stage: "single",
              reason: input.reason,
              decidedBy: userId,
              decidedBySub: callerSub,
              authorityTier: caller.tier,
            })
            .returning();
          return row;
        });
        await emitDecisionAudit(db, `underwriting.${input.decision}`, app.id, userId, {
          applicationRef: app.applicationRef,
          decisionId: decisionRow.id,
          reason: input.reason,
        });
        return {
          outcome: input.decision,
          decisionId: decisionRow.id,
          applicationId: app.id,
          stage: "single" as const,
          cession: null,
        };
      }

      // ── Approval path ──────────────────────────────────────────────────
      if (!Number.isFinite(sumInsured) || sumInsured <= 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Application ${app.applicationRef} has no recorded sum insured — cannot assess authority (fail-closed)`,
        });
      }
      const authority = await assertDecisionAuthority(db, ctx, { coverageType, sumInsured });

      // Automatable guideline enforcement (pack version stamped on the decision).
      const pack = coverageType ? await getActiveGuidelinePack(db, coverageType) : null;
      const loadingPct = input.loadingPct ?? Number(app.loadingPct ?? 0);
      const violations = evaluateApprovalAgainstPack(pack?.parsedRules ?? null, {
        sumInsured,
        loadingPct: Number.isFinite(loadingPct) ? loadingPct : 0,
      });
      if (violations.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            `GUIDELINE_VIOLATION (${coverageType} pack v${pack?.version}): ` +
            violations.map((v) => v.message).join("; ") +
            " — decline or escalate; approvals outside the guideline pack are refused",
        });
      }

      // An approval must carry a premium basis — the W5-A bind gate and the
      // cession hook both consume finalPremium.
      const finalPremium = input.finalPremium ?? Number(app.proposedPremium ?? NaN);
      if (!Number.isFinite(finalPremium) || finalPremium <= 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Approval requires a positive finalPremium (application carries no proposed premium to fall back to)",
        });
      }

      // Maker-checker: bands flagged in the authority matrix need a second,
      // distinct underwriter to countersign the recorded maker decision.
      if (authority.requiresMakerChecker && !input.checkerOfDecisionId) {
        const [makerRow] = await db
          .insert(uwReferralDecisions)
          .values({
            applicationId: app.id,
            applicationRef: app.applicationRef,
            decision: "approved",
            stage: "maker",
            reason: input.reason,
            decidedBy: userId,
            decidedBySub: callerSub,
            authorityTier: authority.caller.tier,
            guidelinePackId: pack?.id ?? null,
            finalPremium: String(finalPremium),
            loadingPct: String(loadingPct),
          })
          .returning();
        await emitDecisionAudit(db, "underwriting.approval_maker", app.id, userId, {
          applicationRef: app.applicationRef,
          decisionId: makerRow.id,
          tier: authority.caller.tier,
        });
        return {
          outcome: "maker_recorded" as const,
          decisionId: makerRow.id,
          applicationId: app.id,
          stage: "maker" as const,
          cession: null,
          message:
            `${authority.governing.tier} band requires maker-checker — a second, distinct underwriter ` +
            `must countersign decision ${makerRow.id} before the application is approved`,
        };
      }

      let stage: "single" | "checker" = "single";
      if (authority.requiresMakerChecker && input.checkerOfDecisionId) {
        const [maker] = await db
          .select()
          .from(uwReferralDecisions)
          .where(eq(uwReferralDecisions.id, input.checkerOfDecisionId))
          .limit(1);
        if (
          !maker ||
          maker.applicationId !== app.id ||
          maker.decision !== "approved" ||
          maker.stage !== "maker"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `checkerOfDecisionId ${input.checkerOfDecisionId} is not a pending maker approval for application ${app.applicationRef}`,
          });
        }
        // SoD: the checker must be a DIFFERENT verifiable identity than the
        // maker (fail-closed — never assumed distinct, AB-8).
        if (maker.decidedBySub === callerSub) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "MAKER_CHECKER_VIOLATION: maker and checker must be distinct underwriters",
          });
        }
        stage = "checker";
      }

      // 2026-12-01 (W5-C fix1, verifier note): flip + decision row in ONE
      // transaction (closes the crash window between an approved status and
      // its durable decision record). The expected-state guard stays inside
      // the tx — unchanged race contract: exactly one winner, loser gets
      // CONFLICT and rolls back.
      const decisionRow = await db.transaction(async (tx) => {
        const updated = await tx
          .update(underwritingApplications)
          .set({
            status: "approved",
            underwriterId: userId,
            underwriterNotes: input.reason,
            reviewedAt: new Date(),
            finalPremium: String(finalPremium),
            loadingPct: String(loadingPct),
            conditions: input.conditions ?? app.conditions,
            exclusions: input.exclusions ?? app.exclusions,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(underwritingApplications.id, app.id),
              inArray(underwritingApplications.status, [...DECIDABLE_STATUSES])
            )
          )
          .returning({ id: underwritingApplications.id });
        if (updated.length === 0) {
          throw new TRPCError({ code: "CONFLICT", message: "Application was decided concurrently — reload and retry" });
        }

        const [row] = await tx
          .insert(uwReferralDecisions)
          .values({
            applicationId: app.id,
            applicationRef: app.applicationRef,
            decision: "approved",
            stage,
            checkerOfDecisionId: stage === "checker" ? input.checkerOfDecisionId! : null,
            reason: input.reason,
            decidedBy: userId,
            decidedBySub: callerSub,
            authorityTier: authority.caller.tier,
            guidelinePackId: pack?.id ?? null,
            finalPremium: String(finalPremium),
            loadingPct: String(loadingPct),
          })
          .returning();
        return row;
      });

      // Auto-cession hook (W5-C item 5): sum insured above treaty retention →
      // cession queued + transfer attempted; failures are queued + fail-loud,
      // never block the approval.
      const cession = await triggerAutoCessionForApproval(db, {
        id: app.id,
        applicationRef: app.applicationRef,
        sumInsured,
        premiumAmount: finalPremium,
        coverageType,
      });

      await emitDecisionAudit(db, "underwriting.approved", app.id, userId, {
        applicationRef: app.applicationRef,
        decisionId: decisionRow.id,
        stage,
        tier: authority.caller.tier,
        guidelinePackId: pack?.id ?? null,
        finalPremium,
        cession,
      });
      return {
        outcome: "approved" as const,
        decisionId: decisionRow.id,
        applicationId: app.id,
        stage,
        cession,
      };
    }),

  /**
   * Reconciliation: retry failed auto-cession transfers (reinsurer outage
   * recovery). Gated like the queue; per-row outcomes, never throws on
   * individual failures.
   */
  retryFailedCessions: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(200).default(50) }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      await resolveCallerAuthority(db, ctx);
      const result = await processCessionQueue(db, { limit: input.limit });
      await emitDecisionAudit(db, "underwriting.cession_retry", 0, ctx.user?.id ?? undefined, result);
      return result;
    }),

  /** Cession queue visibility for the workbench (fail-loud surfacing). */
  cessionQueue: protectedProcedure
    .input(
      z.object({
        status: z.enum(["all", "pending", "completed", "failed"]).default("all"),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      await resolveCallerAuthority(db, ctx);
      const conditions = input.status === "all" ? undefined : eq(uwCessionQueue.status, input.status);
      return db
        .select()
        .from(uwCessionQueue)
        .where(conditions)
        .orderBy(desc(uwCessionQueue.id))
        .limit(input.limit)
        .offset(input.offset);
    }),
});

// Re-export for tests/registration docs; the root registry edit itself is
// owned by the merge lead (see w5c-report.md registration instructions).
export type UnderwritingReferralsRouter = typeof underwritingReferralsRouter;
