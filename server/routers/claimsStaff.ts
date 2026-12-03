/**
 * 2026-12-01 (W8-B): claims STAFF workbench — real data + REAL actions.
 *
 * Every procedure is adminProcedure (JWT + role=admin + Permify); member
 * sessions get FORBIDDEN, anonymous get UNAUTHORIZED.
 *
 * DESIGN — W5-B READ-ONLY: the queue/detail views READ the same tables and
 * LIBS the member surfaces use (claimSla, claimExclusions); staff WRITES go
 * through the W5-B hardened cores/libs directly:
 *   - settle → settleClaimPaymentCore (server/lib/claimSettlement.ts) — the
 *     ONE settlement path: fraud gate, beneficiary, claim-keyed idempotency,
 *     Redis lock, TigerBeetle, GL outbox.
 *   - adjudicate/refuse → the adjudication guard sequence is REPLICATED
 *     here (adjudicateClaimCore below), because routing staff writes through
 *     insuranceWorkflowsRouter.createCaller(ctx) is production-dead: a
 *     sub-router createCaller executes with the UNPREFIXED path and the
 *     fail-closed financial gate (permifyMiddleware.ts:270-292) maps
 *     operations by FULL path ("insuranceWorkflows.adjudicateClaim") — the
 *     delegated call is ALWAYS FORBIDDEN (W8-B verifier B3, observed live).
 *     The replication imports insuranceWorkflows' EXPORTED contract
 *     (ADJUDICATABLE_FROM_STATUSES) and the same libs/schema so the guard
 *     sequence stays byte-equivalent in behavior; insuranceWorkflows.ts
 *     itself is never edited (forbidden by partition).
 *   - callerKeycloakSub is NOT exported from insuranceWorkflows (file-local
 *     helper, :184); the equivalent staffKeycloakSub is implemented here.
 *
 * PERMIFY MAPPING NOTE (for lead review — permifyMiddleware.ts NOT edited):
 * these procedures are adminProcedure, which does not consult
 * ROUTER_OPERATION_MAP; the financial-gate bypass only breaks DELEGATED
 * createCaller paths, which this router no longer uses. If the org wants
 * claimsStaff ops financially mapped as first-class operations, that is a
 * permifyMiddleware ROUTER_OPERATION_MAP addition for the lead.
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  auditLog,
  beneficiaries,
  claimDocuments,
  claimReserves,
  claimStpRuleTraces,
  claims,
  claimSlaBreaches,
  claimWorkflowEvents,
  coverageItems,
  fraudAssessments,
  insuranceProducts,
  policies,
  users,
} from "../../drizzle/schema";
import { financialProcedure } from "../_core/permifyMiddleware";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { ADJUDICATABLE_FROM_STATUSES } from "./insuranceWorkflows";
import { checkClaimExclusions } from "../lib/claimExclusions";
import {
  approveRecovery,
  listRecoveriesForClaim,
  recordRecovery,
} from "../lib/claimRecoveries";
import {
  adjustReserve,
  listReserveHistory,
  setInitialCaseReserve,
} from "../lib/claimReserves";
import { settleClaimPaymentCore } from "../lib/claimSettlement";
import {
  computeClaimSlaDeadlines,
  loadClaimSlaTargets,
  lobForCoverageType,
  resolveClaimSlaTarget,
  type ClaimSlaTarget,
} from "../lib/claimSla";
import { nairaToKobo, koboToNaira } from "../lib/moneyKobo";
import { enqueueOutboxEvent } from "../lib/outboxEmit";
import { emitClaimOutcomeRecorded } from "../lib/feedbackEvents";
import { evaluateStpDecision } from "../lib/stpAutoDecision";
// Exported contract only (const); insuranceWorkflows.ts is NOT edited.

/**
 * 2026-12-01 (W8-B fix2, B5): repo-standard drizzle handle type — the same
 * convention as insuranceWorkflows.ts:200 and claimSettlement.ts:59
 * (SettlementDb). Typing this once removes the `any` cascades the eslint
 * burn-down ratchet flagged.
 */
type DbHandle = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const TERMINAL_STATES: readonly string[] = ["paid", "rejected", "closed"];

/**
 * 2026-12-01 (W8-B): equivalent of insuranceWorkflows.ts:184's file-local
 * callerKeycloakSub (not exported there) — fail-closed SoD identity.
 */
function staffKeycloakSub(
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

/** Non-blocking audit row (same shape as insuranceWorkflows.emitAuditLog). */
async function auditStaffAction(
  d: DbHandle,
  action: string,
  claimId: number,
  userId: number | undefined,
  details: Record<string, unknown>
) {
  try {
    await d.insert(auditLog).values({
      action,
      resource: "claim",
      resourceId: String(claimId),
      agentId: userId ?? null,
      metadata: { ...details, userId: userId ?? null, source: "claimsStaff" },
      createdAt: new Date(),
    });
  } catch {
    // Non-blocking (same convention as insuranceWorkflows.emitAuditLog)
  }
}

/**
 * SLA deadlines via the claimSla LIB (policy-doc-driven targets). Returns
 * null when the LOB target is not seeded — an HONEST "no target configured"
 * rather than an assumed window (the lib itself fails loud on purpose).
 */
function slaDeadlinesFor(
  targets: ClaimSlaTarget[],
  coverageType: string | null | undefined,
  reportedDate: Date | string
): ReturnType<typeof computeClaimSlaDeadlines> | null {
  const lob = lobForCoverageType(coverageType);
  let target: ClaimSlaTarget;
  try {
    target = resolveClaimSlaTarget(targets, lob);
  } catch {
    return null;
  }
  return computeClaimSlaDeadlines(new Date(reportedDate), target);
}

/**
 * 2026-12-01 (W8-B): adjudication core — replicates the guard sequence of
 * insuranceWorkflows.adjudicateClaim (:1674-1876) step-for-step so staff
 * actions keep exclusions enforcement, fail-closed SoD, caps, deductible
 * resolution, atomic expected-state guard, workflow event, RBNS reserve,
 * and audit. Reason for replication documented in the file header (B3).
 */
async function adjudicateClaimCore(
  d: DbHandle,
  ctx: { user?: { id?: number | null; keycloakSub?: string | null } | null },
  input: {
    claimId: number;
    decision: "approved" | "partially_approved" | "rejected";
    approvedAmount?: number;
    rejectionReason?: string;
    investigationNotes?: string;
  }
) {
  const statusMap = {
    approved: "approved",
    partially_approved: "partially_approved",
    rejected: "rejected",
  } as const;

  if (
    input.decision !== "rejected" &&
    (input.approvedAmount === undefined ||
      !Number.isFinite(input.approvedAmount) ||
      input.approvedAmount <= 0)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "approvedAmount must be a positive number for approved/partially_approved decisions",
    });
  }

  const [claim] = await d.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

  // Exclusions enforcement (approvals only; rejections always allowed).
  if (input.decision !== "rejected") {
    const [claimPolicy] = await d
      .select({ productId: policies.productId })
      .from(policies)
      .where(eq(policies.id, claim.policyId))
      .limit(1);
    const exclusion = await checkClaimExclusions(d, {
      productId: claimPolicy?.productId ?? null,
      policyId: claim.policyId,
      claimType: claim.claimType,
    });
    if (exclusion.excluded) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          `Claim ${input.claimId} is excluded (${exclusion.matched!.source}: ` +
          `'${exclusion.matched!.exclusionCode}'${exclusion.matched!.description ? ` — ${exclusion.matched!.description}` : ""}) ` +
          `matches claimType '${claim.claimType}' — approval refused; adjudicate as rejected with the exclusion as the reason`,
      });
    }
  }

  const fromStatus = claim.status;

  // Segregation of duties: adjudicator ≠ claimant ≠ filer (fail-closed
  // identity), identical to insuranceWorkflows.adjudicateClaim.
  const adjudicatorSub = staffKeycloakSub(ctx, "adjudicateClaim");
  if (ctx.user?.id != null && claim.claimantId === ctx.user.id) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Segregation of duties: the claimant cannot adjudicate their own claim",
    });
  }
  const [filingEvent] = await d
    .select({ triggeredBy: claimWorkflowEvents.triggeredBy })
    .from(claimWorkflowEvents)
    .where(
      and(
        eq(claimWorkflowEvents.claimId, input.claimId),
        eq(claimWorkflowEvents.eventType, "claim.submitted")
      )
    )
    .orderBy(claimWorkflowEvents.id)
    .limit(1);
  if (filingEvent?.triggeredBy != null) {
    if (filingEvent.triggeredBy === ctx.user?.id) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Segregation of duties: the claim filer cannot adjudicate the same claim",
      });
    }
    const [filer] = await d
      .select({ keycloakSub: users.keycloakSub })
      .from(users)
      .where(eq(users.id, filingEvent.triggeredBy))
      .limit(1);
    if (filer && filer.keycloakSub === adjudicatorSub) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Segregation of duties: the claim filer cannot adjudicate the same claim (Keycloak identity match)",
      });
    }
  }

  // Caps: approval can never exceed claimedAmount nor sum insured.
  if (input.decision !== "rejected") {
    const claimedAmount = Number(claim.claimedAmount);
    if (input.approvedAmount! > claimedAmount) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `approvedAmount ${input.approvedAmount} exceeds claimedAmount ${claimedAmount}`,
      });
    }
    const [policy] = await d
      .select({ sumInsured: policies.sumInsured })
      .from(policies)
      .where(eq(policies.id, claim.policyId))
      .limit(1);
    const sumInsured = Number(policy?.sumInsured ?? NaN);
    if (Number.isFinite(sumInsured) && input.approvedAmount! > sumInsured) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `approvedAmount ${input.approvedAmount} exceeds policy sum insured ${sumInsured}`,
      });
    }
  }

  // Deductible resolution: max single coverage deductible, ₦0 honest default.
  let resolvedDeductibleKobo = 0;
  if (input.decision !== "rejected") {
    const covRows = await d
      .select({ deductible: coverageItems.deductible })
      .from(coverageItems)
      .where(eq(coverageItems.policyId, claim.policyId));
    for (const c of covRows) {
      const dd = nairaToKobo(c.deductible ?? "0");
      if (dd > resolvedDeductibleKobo) resolvedDeductibleKobo = dd;
    }
  }
  const payoutKoboReserve =
    input.decision === "rejected"
      ? 0
      : Math.max(0, nairaToKobo(String(input.approvedAmount ?? 0)) - resolvedDeductibleKobo);

  // 2026-12-03 W21: atomic adjudication — state write + outbox + audit in ONE
  // drizzle transaction. Previously the event emission was best-effort AFTER
  // the DB commit (catch-and-log), so a broker outage silently dropped events
  // while the state mutation was already durable.
  await d.transaction(async (tx) => {
    // Atomic expected-state guard (concurrent adjudications cannot both win).
    const updated = await tx
      .update(claims)
      .set({
        status: statusMap[input.decision],
        approvedAmount:
          input.decision === "rejected" ? null : String(input.approvedAmount),
        deductible: input.decision === "rejected" ? null : koboToNaira(resolvedDeductibleKobo),
        rejectionReason: input.rejectionReason ?? null,
        investigationNotes: input.investigationNotes ?? null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(claims.id, input.claimId), inArray(claims.status, [...ADJUDICATABLE_FROM_STATUSES]))
      )
      .returning({ id: claims.id });
    if (updated.length === 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `Claim ${input.claimId} cannot be adjudicated from status '${fromStatus}'`,
      });
    }

    await tx.insert(claimWorkflowEvents).values({
      claimId: input.claimId,
      eventType: `claim.${input.decision}`,
      fromStatus,
      toStatus: statusMap[input.decision],
      triggeredBy: ctx.user?.id ?? null,
      payload: { approvedAmount: input.approvedAmount, rejectionReason: input.rejectionReason },
    });

    // 2026-12-03 W21: outbox insert (throwing) — rolls back the whole
    // transaction if the event row cannot be written. The Go relay
    // (outbox-relay-go/main.go) guarantees at-least-once publish to Kafka.
    await enqueueOutboxEvent(tx, {
      aggregateId: String(input.claimId),
      aggregateType: "claim",
      eventType: `claim.${input.decision}`,
      topic: "claims-events",
      payload: {
        eventType: `claim.${input.decision}`,
        claimId: input.claimId,
        approvedAmount: input.approvedAmount,
      },
    });

    // Opening RBNS case reserve on decided claims (append-only).
    if (input.decision !== "rejected") {
      await tx.insert(claimReserves).values({
        claimId: input.claimId,
        reserveAmount: koboToNaira(payoutKoboReserve),
        reserveType: "rbns",
        reason: "adjudication_opening_reserve",
        setBy: ctx.user?.id ?? null,
      });
    }

    // 2026-12-03 W21: audit log now throws inside the tx — a failed audit
    // insert rolls back the adjudication, preventing silent compliance loss.
    await tx.insert(auditLog).values({
      action: "CLAIM_ADJUDICATED",
      resource: "claim",
      resourceId: String(input.claimId),
      agentId: ctx.user?.id ?? null,
      metadata: {
        decision: input.decision,
        approvedAmount: input.approvedAmount ?? null,
        adjudicatorKeycloakSub: adjudicatorSub,
        source: "claimsStaff",
      },
      createdAt: new Date(),
    });
  });

  // W32 (2026-12-03): feedback outbox — final outcome for the learning layer
  // (gold_claim_outcomes). Best-effort, post-commit: never blocks adjudication.
  await emitClaimOutcomeRecorded(d, {
    claimId: input.claimId,
    finalStatus: statusMap[input.decision],
    approvedAmount: input.decision === "rejected" ? null : input.approvedAmount ?? null,
    fraudConfirmed: claim.isFraudSuspected === true && input.decision === "rejected",
    settledAt: null, // settlement timestamp is stamped by the settlement path
    adjudicatorId: ctx.user?.id ?? null,
  });

  return { success: true };
}

export const claimsStaffRouter = router({
  /** Real queue: live claim states + SLA-breach-first ordering. */
  queue: adminProcedure
    .input(
      z.object({
        status: z.string().max(40).optional(),
        slaBreachOnly: z.boolean().optional(),
        escalatedOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const filters = [];
      if (input.status)
        filters.push(
          eq(claims.status, input.status as (typeof claims.status.enumValues)[number])
        );
      if (input.escalatedOnly) filters.push(eq(claims.status, "escalated"));
      if (input.slaBreachOnly) {
        filters.push(
          inArray(
            claims.id,
            d.selectDistinct({ id: claimSlaBreaches.claimId }).from(claimSlaBreaches)
          )
        );
      }
      const rows = await d
        .select({
          claim: claims,
          policyNumber: policies.policyNumber,
          coverageType: policies.coverageType,
          productName: insuranceProducts.name,
        })
        .from(claims)
        .leftJoin(policies, eq(claims.policyId, policies.id))
        .leftJoin(insuranceProducts, eq(policies.productId, insuranceProducts.id))
        .where(filters.length ? and(...filters) : undefined)
        .orderBy(desc(claims.createdAt))
        .limit(input.limit)
        .offset(input.offset);
      const breachRows = await d
        .selectDistinct({ claimId: claimSlaBreaches.claimId })
        .from(claimSlaBreaches);
      const breached = new Set(breachRows.map((b) => b.claimId));
      const targets = await loadClaimSlaTargets(d);
      const out = rows.map((r) => {
        const deadlines = slaDeadlinesFor(targets, r.coverageType, r.claim.createdAt);
        // 2026-12-02 W15: additive triage fields from claim metadata.
        const meta = (r.claim.metadata ?? {}) as Record<string, unknown>;
        const intakeScores = meta.intakeScores as Record<string, unknown> | undefined;
        return {
          id: r.claim.id,
          claimNumber: r.claim.claimNumber,
          status: r.claim.status,
          claimType: r.claim.claimType,
          claimedAmount: r.claim.claimedAmount,
          approvedAmount: r.claim.approvedAmount,
          policyNumber: r.policyNumber,
          productName: r.productName,
          createdAt: r.claim.createdAt,
          slaBreached: breached.has(r.claim.id),
          slaDeadlines: deadlines,
          // W15 triage surface (additive):
          intakeFraudScore: intakeScores?.fraudScore ?? r.claim.fraudScore ?? null,
          damageSummary: {
            score: intakeScores?.damageScore ?? null,
            labels: (intakeScores?.damageLabels as string[]) ?? [],
          },
          duplicateFlags: (intakeScores?.duplicateFlags as string[]) ?? [],
          stpEligible: (intakeScores?.stpEligible as boolean | undefined) ?? null,
          stpReasons: (intakeScores?.stpReasons as string[]) ?? [],
        };
      });
      // SLA-breach-first ordering (breaches surface above non-breached).
      out.sort((a, b) => Number(b.slaBreached) - Number(a.slaBreached));
      const [{ n }] = await d
        .select({ n: sql<number>`count(*)::int` })
        .from(claims)
        .where(filters.length ? and(...filters) : undefined);
      return { total: n, items: out };
    }),

  /** Real single-claim detail: docs, timeline, fraud state, exclusions, SLA. */
  detail: adminProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [row] = await d
        .select({
          claim: claims,
          policyNumber: policies.policyNumber,
          coverageType: policies.coverageType,
          sumInsured: policies.sumInsured,
          productId: policies.productId,
          productName: insuranceProducts.name,
        })
        .from(claims)
        .leftJoin(policies, eq(claims.policyId, policies.id))
        .leftJoin(insuranceProducts, eq(policies.productId, insuranceProducts.id))
        .where(eq(claims.id, input.claimId))
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

      const documents = await d
        .select()
        .from(claimDocuments)
        .where(eq(claimDocuments.claimId, input.claimId))
        .orderBy(desc(claimDocuments.createdAt));
      const timeline = await d
        .select()
        .from(claimWorkflowEvents)
        .where(eq(claimWorkflowEvents.claimId, input.claimId))
        .orderBy(claimWorkflowEvents.id);
      const breaches = await d
        .select()
        .from(claimSlaBreaches)
        .where(eq(claimSlaBreaches.claimId, input.claimId))
        .orderBy(desc(claimSlaBreaches.breachedAt));
      const [fraud] = await d
        .select()
        .from(fraudAssessments)
        .where(eq(fraudAssessments.claimId, input.claimId))
        .orderBy(desc(fraudAssessments.createdAt))
        .limit(1);
      const exclusions = await checkClaimExclusions(d, {
        productId: row.productId ?? null,
        policyId: row.claim.policyId,
        claimType: row.claim.claimType,
      });
      const targets = await loadClaimSlaTargets(d);
      const slaDeadlines = slaDeadlinesFor(targets, row.coverageType, row.claim.createdAt);
      // Real beneficiaries have NO status column (schema :4925) — readiness
      // is "a beneficiary of record exists for the policy".
      const [beneficiary] = await d
        .select({ id: beneficiaries.id })
        .from(beneficiaries)
        .where(eq(beneficiaries.policyId, row.claim.policyId))
        .limit(1);

      // 2026-12-02 W15: additive triage fields from claim metadata.
      const meta = (row.claim.metadata ?? {}) as Record<string, unknown>;
      const intakeScores = meta.intakeScores as Record<string, unknown> | undefined;

      return {
        claim: row.claim,
        policyNumber: row.policyNumber,
        productName: row.productName,
        sumInsured: row.sumInsured,
        documents,
        timeline,
        sla: { deadlines: slaDeadlines, breaches },
        fraud: {
          isFraudSuspected: row.claim.isFraudSuspected === true,
          fraudScore: row.claim.fraudScore ?? null,
          latestAssessment: fraud ?? null,
        },
        exclusions,
        settleReadiness: {
          settleable: !TERMINAL_STATES.includes(row.claim.status),
          hasApprovedAmount: row.claim.approvedAmount != null,
          hasBeneficiary: !!beneficiary,
        },
        // W15 triage surface (additive):
        triage: {
          intakeFraudScore: intakeScores?.fraudScore ?? row.claim.fraudScore ?? null,
          damageSummary: {
            score: intakeScores?.damageScore ?? null,
            labels: (intakeScores?.damageLabels as string[]) ?? [],
          },
          duplicateFlags: (intakeScores?.duplicateFlags as string[]) ?? [],
          stpEligible: (intakeScores?.stpEligible as boolean | undefined) ?? null,
          stpReasons: (intakeScores?.stpReasons as string[]) ?? [],
          ocrStatus: (intakeScores?.ocrStatus as string | undefined) ?? null,
        },
      };
    }),

  /**
   * Approve / partially approve — via adjudicateClaimCore (see header for
   * why this is NOT a createCaller delegation: the financial permify gate
   * maps full paths only; W8-B verifier B3).
   */
  // 2026-12-02 W20-A: fail-closed RBAC — money path moved to financialProcedure.
  adjudicate: financialProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        decision: z.enum(["approved", "partially_approved"]),
        approvedAmount: z.number().positive(),
        investigationNotes: z.string().max(2000).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return adjudicateClaimCore(d, ctx, input);
    }),

  /** Refuse (reject) with a mandatory reason — same real core. */
  // 2026-12-02 W20-A: fail-closed RBAC — money path moved to financialProcedure.
  refuse: financialProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        rejectionReason: z.string().min(3).max(2000),
        investigationNotes: z.string().max(2000).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return adjudicateClaimCore(d, ctx, { ...input, decision: "rejected" });
    }),

  /**
   * Settle — DIRECT call of the W5-B settleClaimPaymentCore (the ONE
   * hardened settlement path: fraud gate, beneficiary cross-check,
   * claim-keyed idempotency, Redis lock, TigerBeetle, GL outbox). Same
   * guard sequence as insuranceWorkflows.settleClaimPayment (:1958-1990):
   * fail-closed staff identity, then the core does everything else.
   */
  // 2026-12-02 W20-A: fail-closed RBAC — money path moved to financialProcedure.
  settle: financialProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        paymentMethod: z.string().min(1),
        paymentRef: z.string().max(128).optional(),
        beneficiaryName: z.string().optional(),
        beneficiaryAccount: z.string().optional(),
        beneficiaryBank: z.string().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      if (ctx.user?.id == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "settle: caller identity is not verifiable — refusing (fail-closed SoD)",
        });
      }
      const settlerSub = staffKeycloakSub(ctx, "settle");
      const result = await settleClaimPaymentCore(d, {
        claimId: input.claimId,
        paymentMethod: input.paymentMethod,
        paymentRef: input.paymentRef,
        beneficiaryName: input.beneficiaryName,
        beneficiaryAccount: input.beneficiaryAccount,
        beneficiaryBank: input.beneficiaryBank,
        actor: { kind: "staff", userId: ctx.user.id, keycloakSub: settlerSub },
        source: "claimsStaff.settle",
      });
      await auditStaffAction(d, "CLAIM_SETTLED", input.claimId, ctx.user.id, {
        replayed: result.replayed,
        paymentId: result.payment?.id ?? null,
      });
      return {
        idempotent: result.replayed,
        payment: result.payment,
        tigerBeetleRef: result.tbTransferId,
        tbSyncStatus: result.tbSyncStatus,
      };
    }),

  /** Real guarded transition to 'escalated' (non-terminal only). */
  // 2026-12-02 W20-A: fail-closed RBAC — money path moved to financialProcedure.
  escalate: financialProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        reason: z.string().min(3).max(2000),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [claim] = await d.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      if (TERMINAL_STATES.includes(claim.status)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Claim ${input.claimId} is already terminal ('${claim.status}') — cannot escalate`,
        });
      }
      if (claim.status === "escalated") {
        return { success: true, status: "escalated", idempotent: true };
      }
      const updated = await d
        .update(claims)
        .set({ status: "escalated", updatedAt: new Date() })
        .where(and(eq(claims.id, input.claimId), sql`${claims.status} != 'escalated'`))
        .returning({ id: claims.id });
      if (updated.length === 0) {
        return { success: true, status: "escalated", idempotent: true };
      }
      await d.insert(claimWorkflowEvents).values({
        claimId: input.claimId,
        eventType: "claim.escalated",
        triggeredBy: ctx.user?.id ?? null,
        triggeredByRole: "claims_adjuster",
        payload: { reason: input.reason, source: "claimsStaff" },
      });
      await auditStaffAction(d, "claim.escalate", input.claimId, ctx.user?.id ?? undefined, {
        reason: input.reason,
      });
      return { success: true, status: "escalated", idempotent: false };
    }),

  /** Record a documents-requested event on the claim timeline (real row). */
  requestDocuments: adminProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        note: z.string().min(3).max(2000),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [claim] = await d.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      await d.insert(claimWorkflowEvents).values({
        claimId: input.claimId,
        eventType: "claim.documents_requested",
        triggeredBy: ctx.user?.id ?? null,
        triggeredByRole: "claims_adjuster",
        payload: { note: input.note, source: "claimsStaff" },
      });
      await auditStaffAction(d, "claim.documents_requested", input.claimId, ctx.user?.id ?? undefined, {
        note: input.note,
      });
      return { success: true, recorded: true };
    }),

  // ─── W26: Recoveries ledger ───────────────────────────────────────────────
  /** Record a recovery (salvage/subrogation/third-party) against a claim. */
  recordRecovery: financialProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        recoveryType: z.enum(["salvage", "subrogation", "third_party"]),
        amount: z.number().positive(),
        currency: z.string().max(3).optional(),
        thirdParty: z.string().max(500).optional(),
        notes: z.string().max(2000).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      if (ctx.user?.id == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "recordRecovery: caller identity not verifiable" });
      }
      const rec = await recordRecovery(d, {
        claimId: input.claimId,
        recoveryType: input.recoveryType,
        amount: input.amount,
        currency: input.currency,
        thirdParty: input.thirdParty,
        notes: input.notes,
        recordedBy: ctx.user.id,
      });
      await auditStaffAction(d, "CLAIM_RECOVERY_RECORDED", input.claimId, ctx.user.id, {
        recoveryId: rec.id,
        recoveryType: input.recoveryType,
        amount: input.amount,
      });
      return { recoveryId: rec.id, status: rec.status };
    }),

  /** Approve a recorded recovery and net against claim incurred. */
  approveRecovery: financialProcedure
    .input(
      z.object({
        recoveryId: z.number().int().positive(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      if (ctx.user?.id == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "approveRecovery: caller identity not verifiable" });
      }
      const rec = await approveRecovery(d, {
        recoveryId: input.recoveryId,
        approvedBy: ctx.user.id,
      });
      await auditStaffAction(d, "CLAIM_RECOVERY_APPROVED", rec.claimId, ctx.user.id, {
        recoveryId: rec.id,
        amount: rec.amount,
      });
      return { recoveryId: rec.id, status: rec.status };
    }),

  /** List recoveries for a claim. */
  listRecoveries: adminProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const rows = await listRecoveriesForClaim(d, input.claimId);
      return rows;
    }),

  // ─── W26: Case reserves ───────────────────────────────────────────────────
  /** Set initial case reserve on claim registration (product-as-data formula). */
  setInitialReserve: financialProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const result = await setInitialCaseReserve(d, {
        claimId: input.claimId,
        actorId: ctx.user?.id ?? null,
      });
      await auditStaffAction(d, "CLAIM_RESERVE_INITIAL_SET", input.claimId, ctx.user?.id ?? undefined, {
        reserveAmount: result.reserveAmount,
        source: result.source,
      });
      return result;
    }),

  /** Adjust (increase/decrease) a claim reserve with reason + actor + audit. */
  adjustReserve: financialProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        newAmount: z.number().min(0),
        reason: z.string().min(3).max(2000),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const result = await adjustReserve(d, {
        claimId: input.claimId,
        newAmount: input.newAmount,
        reason: input.reason,
        actorId: ctx.user?.id ?? null,
      });
      await auditStaffAction(d, "CLAIM_RESERVE_ADJUSTED", input.claimId, ctx.user?.id ?? undefined, {
        priorAmount: result.priorAmount,
        newAmount: result.newAmount,
        movementType: result.movementType,
        reason: input.reason,
      });
      return result;
    }),

  /** List reserve history for a claim. */
  listReserves: adminProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const rows = await listReserveHistory(d, input.claimId);
      return rows;
    }),

  // ─── W26: STP rule traces ─────────────────────────────────────────────────
  /** Run STP decision manually and return rule traces (read-only, no state change). */
  evaluateStp: adminProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const decision = await evaluateStpDecision(d, input.claimId);
      return decision;
    }),

  /** List STP rule traces for a claim. */
  listStpTraces: adminProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const rows = await d
        .select()
        .from(claimStpRuleTraces)
        .where(eq(claimStpRuleTraces.claimId, input.claimId))
        .orderBy(claimStpRuleTraces.evaluatedAt);
      return rows;
    }),
});
