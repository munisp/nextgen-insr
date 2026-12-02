// TypeScript enabled — Sprint 98 comprehensive insurance workflows
/**
 * insuranceWorkflows.ts — Complete Insurance Stakeholder Workflow Router
 *
 * Covers ALL permutations of stakeholder actions:
 *   1. Policyholder: quote → bind → pay premium → file claim → renew → cancel
 *   2. Broker: submit application → track status → manage portfolio
 *   3. Underwriter: assess risk → approve/decline/refer → set conditions
 *   4. Claims Adjuster: receive claim → investigate → adjudicate → settle
 *   5. Actuary: compute reserves → run mortality tables → IFRS17 reporting
 *   6. Compliance Officer: NAICOM filings → NDPR audit → AML checks
 *   7. Reinsurer: cession management → treaty administration → recovery
 *   8. Agent: sell policies → collect premiums → service customers
 *   9. Supervisor: approve overrides → monitor SLA → escalate
 *  10. Admin: product management → system config → user management
 */
import { TRPCError } from "@trpc/server";
import crypto from "node:crypto";
import { eq, desc, and, sql, count, sum, gte, lte, or, asc, isNull, isNotNull, inArray } from "drizzle-orm";
import { z } from "zod";

import {
  users,
  policies,
  claims,
  claimRecoveries,
  claimReserves,
  beneficiaries,
  endorsements,
  policyRenewals,
  coverageItems,
  riskAssessments,
  underwritingAssessments,
  actuarialReserves,
  reinsuranceTreaties,
  reinsuranceCessions,
  brokers,
  premiumPayments,
  naicomReports,
  actuarialTables,
  policyWorkflowEvents,
  claimWorkflowEvents,
  stakeholderProfiles,
  ifrs17MeasurementGroups,
  insuranceProducts,
  claimDocuments,
  claimDocumentHashes,
  daprWorkflowState,
  fluvioEventLog,
  tigerBeetleSyncLog,
  auditLog,
  policyLifecycleStates,
  claimAppeals,
  commissionClawbacks,
} from "../../drizzle/schema";
import { policyQuotes, underwritingApplications } from "../../drizzle/schema.additions";
import { router, protectedProcedure } from "../_core/trpc";
import { financialProcedure } from "../_core/permifyMiddleware";
import { publishInsuranceEvent } from "../daprClient";
import { getDb } from "../db";
// 2026-11-30 (W5-A): canonical pricing + underwriting gate for getQuote/
// bindPolicy (items 1-2) — import/order-sorted (W5-A fix1, R3).
import { runUnderwritingCheck } from "../journey-activities";
import { enqueueGlPosting } from "../lib/glBridge";
import { enqueueOutboxEvent } from "../lib/outboxEmit";
// 2026-12-01 (W5-B items 1+3): the single hardened claim-settlement core —
// this router's settleClaimPayment and the journey/parametric activity both
// delegate to it (see server/lib/claimSettlement.ts header).
import { settleClaimPaymentCore } from "../lib/claimSettlement";
// 2026-12-01 (W5-B items 4+6): claims SLA engine surface + exclusions
// enforcement (adjudicateClaim).
import { checkClaimExclusions } from "../lib/claimExclusions";
import { loadClaimSlaTargets, sweepClaimSlaBreaches } from "../lib/claimSla";
import { nairaToKobo, koboToNaira, proRataKobo, wholeDaysBetween } from "../lib/moneyKobo";
import {
  PRODUCT_CODE_REGEX,
  naicomClassFor,
} from "../lib/niiraTaxonomy";
import {
  APPEAL_SLA_DAYS,
  COOLING_OFF_DAYS,
  getOrInitLifecycle,
  isInGracePeriod,
  sweepPolicyLifecycle,
  validateIncidentWindow,
  validateReinstatement,
  validateWaitingPeriod,
} from "../lib/policyLifecycle";
import { priceViaActuaryIfManaged, actuaryLineForCoverageType } from "../lib/pricingRouter";
import { resolveRating, RatingUnavailableError, persistRatingStages } from "../lib/ratingEngine";
import { assertRolloutGate } from "../lib/productRolloutGate";
import { resolveAutoBindAuthority } from "../lib/underwritingAuthority";
import { pricingOverrideSignoffs } from "../../drizzle/schema.uw";
import { computeUnderwritingRiskScore } from "../lib/riskScoring";
import { assertTenantOwnership } from "../middleware/tenantIsolation";
import { tbCreateTransfer, withTbCompensation } from "../tbClient";
import { getTemporalClient } from "../temporal";
import { flagRefundLoopIfAbusive } from "../lib/refundLoopDetection";
// 2026-12-02 W15: intake-time AI wiring + STP auto-decision.
import { runClaimIntakeAi } from "../lib/claimIntakeAi";
import { applyStpDecision } from "../lib/stpAutoDecision";

// ─── Claim state-machine guards (F11-1/F11-3, DD-TSSTATE) ────────────────────
/**
 * Adjudication (approve / partially approve / reject) is only reachable from
 * pre-decision states. Decided/terminal states (approved, partially_approved,
 * rejected, paid, closed) are NOT re-enterable — a decided claim can only
 * move forward via settlement.
 */
export const ADJUDICATABLE_FROM_STATUSES = [
  "submitted",
  "under_review",
  "investigation",
  "appealed",
  "escalated",
  // M-wave (W1, 2026-09-19): journey-routed staff adjudication queue claims
  // are adjudicable via this hardened path (SoD enforced below).
  "pending_adjudication",
] as const;

/**
 * Settlement pays the recorded approvedAmount exactly once per claim and only
 * from an approved decision state. Anything else (submitted/under_review/
 * rejected/paid/closed/...) is rejected BEFORE any money moves.
 */
export const SETTLEABLE_CLAIM_STATUSES = [
  "approved",
  "partially_approved",
] as const;

/**
 * Assignment (CA-1) is only reachable from pre-decision states (INS-7):
 * decided/terminal claims (approved/paid/closed/...) must never regress to
 * under_review via a reassignment.
 */
export const ASSIGNABLE_FROM_STATUSES = [
  "submitted",
  "under_review",
  "investigation",
  "appealed",
  "escalated",
  // M-wave (W1, 2026-09-19): staff adjudication queue claims are assignable.
  "pending_adjudication",
] as const;

/** Statuses from which a policy may be cancelled (INS-12). */
export const CANCELLABLE_POLICY_STATUSES = [
  "bound",
  "active",
  "lapsed",
] as const;

// ─── L-wave stakeholder security helpers (L-S-1/2/3, L-P-1/3/4, 2026-09-19) ──
/**
 * Staff gate for insurer-side professional actions. The platform role enum
 * (users.role) only carries "user" | "admin" | "supervisor"; professional
 * roles (underwriter, claims_adjuster, ...) exist on stakeholder_profiles
 * (schema.ts) and in the Keycloak realm, but Keycloak→platform role mapping
 * (keycloak.ts mapKeycloakRoleToPlatformRole) still collapses them to
 * admin/supervisor/user. 2026-09-19: professional-role enforcement beyond
 * admin/supervisor + an active stakeholder_profiles record requires the
 * Keycloak role-mapping work tracked under L-S-5 — disclosed, not faked.
 */
const STAFF_ROLES = ["admin", "supervisor"] as const;

/** Server-side default commission for broker registrations (L-P-1): never caller-set. */
const DEFAULT_BROKER_COMMISSION_RATE = "0.0500";

function callerRole(ctx: { user?: { role?: string } | null }): string | undefined {
  return ctx.user?.role ?? undefined;
}

function isStaff(ctx: { user?: { role?: string } | null }): boolean {
  return (STAFF_ROLES as readonly string[]).includes(callerRole(ctx) ?? "");
}

function requireStaff(ctx: { user?: { role?: string } | null }, action: string): void {
  if (!isStaff(ctx)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `${action} is restricted to insurer staff (admin/supervisor)`,
    });
  }
}

/**
 * Fail-closed Keycloak identity for segregation-of-duties comparisons.
 * Repo convention (AB-8, I-wave): when a principal's identity cannot be
 * verified, the financial action is refused — never assumed distinct.
 */
function callerKeycloakSub(ctx: { user?: { keycloakSub?: string | null } | null }, action: string): string {
  const sub = ctx.user?.keycloakSub ?? null;
  if (!sub) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `${action}: caller identity (keycloakSub) is not verifiable — refusing (fail-closed SoD)`,
    });
  }
  return sub;
}

/**
 * Resolve an active stakeholder_profiles row for a user with one of the
 * given professional roles. Returns null when no qualifying row exists.
 */
async function getActiveStakeholderProfile(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  userId: number,
  roles: readonly string[]
) {
  const rows = await db
    .select()
    .from(stakeholderProfiles)
    .where(
      and(
        eq(stakeholderProfiles.userId, userId),
        eq(stakeholderProfiles.isActive, true),
        inArray(stakeholderProfiles.role, roles as (typeof stakeholderProfiles.$inferSelect)["role"][]),
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

// ─── Helper: Emit audit log entry ─────────────────────────────────────────────
async function emitAuditLog(
  db: Awaited<ReturnType<typeof getDb>>,
  action: string,
  entityType: string,
  entityId: string | number,
  userId: number | undefined,
  details: Record<string, unknown>
) {
  if (!db) return;
  try {
    await db.insert(auditLog).values({
      action,
      resource: entityType,
      resourceId: String(entityId),
      agentId: userId ?? null,
      metadata: { ...details, userId: userId ?? null },
      createdAt: new Date(),
    });
  } catch {
    // Non-blocking
  }
}

// ─── Helper: Emit Fluvio event log ────────────────────────────────────────────
async function emitFluvioEvent(
  db: Awaited<ReturnType<typeof getDb>>,
  topic: string,
  payload: Record<string, unknown>
) {
  if (!db) return;
  try {
    await db.insert(fluvioEventLog).values({
      topic,
      payload,
      processedAt: new Date(),
      status: "processed",
    });
    // Also publish via Dapr pub/sub
    await publishInsuranceEvent(topic, payload);
  } catch {
    // Non-blocking
  }
}

export const insuranceWorkflowsRouter = router({

  // ═══════════════════════════════════════════════════════════════════════════
  // POLICYHOLDER WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** PH-1: Get a premium quote for a product */
  getQuote: protectedProcedure
    .input(z.object({
      productId: z.number(),
      customerId: z.number(),
      coverageAmount: z.number(),
      startDate: z.string(),
      additionalData: z.record(z.string(), z.unknown()).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const product = await db.select().from(insuranceProducts)
        .where(eq(insuranceProducts.id, input.productId)).limit(1);
      if (!product.length) throw new TRPCError({ code: "NOT_FOUND", message: "Product not found" });

      const p = product[0];

      // 2026-11-30 (W5-A item 1): REMOVED the hardcoded
      // minPremium × (1 + coverageRatio×0.15 + ageLoading) formula — it was
      // never a filed rate (underwriting-audit §1.2.2; the same anti-
      // pattern W3-B removed from runUnderwritingCheck). Pricing is now
      // canonical (W5-A item 2 routing rule, server/lib/pricingRouter.ts):
      //   1. actuary-managed line → actuary engine ONLY (a refusal/refers
      //      becomes a referral — NEVER a legacy fallback for a managed
      //      line);
      //   2. otherwise → filed rating tables (resolveRating, itself
      //      fail-closed on no active table);
      //   3. neither → durable REFERRAL to manual pricing (honest error,
      //      no fabricated premium).
      const quoteRef = `QT-${Date.now()}-${input.customerId}`;
      const age = typeof input.additionalData?.age === "number" ? Number(input.additionalData.age) : undefined;

      let annualPremium: number;
      let pricingProvenance: Record<string, unknown>;
      let ratingResult: Awaited<ReturnType<typeof resolveRating>> | null = null;
      try {
        const actuaryPriced = await priceViaActuaryIfManaged({
          db,
          coverageType: p.coverageType,
          sumInsured: input.coverageAmount,
          quoteRef,
          age,
        });
        if (actuaryPriced) {
          annualPremium = actuaryPriced.premiumNaira;
          pricingProvenance = {
            engine: "actuary",
            productLine: actuaryLineForCoverageType(p.coverageType),
            rateVersion: actuaryPriced.rateVersion,
          };
        } else {
          ratingResult = await resolveRating(db, {
            productCode: p.productCode ?? undefined,
            coverageClass: p.coverageType ?? undefined,
            sumInsured: input.coverageAmount,
            age,
          });
          annualPremium = ratingResult.totalPayable;
          pricingProvenance = { engine: "rating_tables", tableId: ratingResult.tableId, version: ratingResult.version, ratingEnginePremium: ratingResult.totalPayable };
        }
      } catch (err) {
        if (err instanceof RatingUnavailableError || (err instanceof TRPCError && err.code === "PRECONDITION_FAILED")) {
          // Durable referral (manual pricing) — mirrors the journey-activities
          // no-filed-rate referral discipline; the quote row is NOT created.
          await db.insert(underwritingApplications).values({
            applicationRef: `UW-REF-${quoteRef}`,
            customerId: input.customerId,
            productId: input.productId,
            sumInsured: String(input.coverageAmount),
            status: "referred",
            riskCategory: "referred",
            conditions: [`getQuote pricing referral: ${err instanceof Error ? err.message : String(err)}`],
            decisionAt: new Date(),
          });
          throw err instanceof TRPCError
            ? err
            : new TRPCError({ code: "PRECONDITION_FAILED", message: (err as Error).message });
        }
        throw err;
      }
      const validUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      // L-wave (L-P-4, 2026-09-19): the quote is PERSISTED (policy_quotes,
      // status "pending", quoteRef bound in metadata) so bindPolicy can
      // resolve → ownership-check → guarded-consume it (same
      // QUOTE_OWNERSHIP/QUOTE_CONSUMED pattern as journey-activities.ts).
      // Previously quoteRef was only echoed into a Fluvio event and bindPolicy
      // never looked it up — caller-supplied premiums/sums bound ghost policies.
      // W25 (2026-12-04): rating stages persisted in the SAME transaction as
      // the quote insert — never computed-and-discarded.
      let quoteRow: typeof policyQuotes.$inferSelect;
      if (ratingResult) {
        await db.transaction(async (tx) => {
          const [q] = await tx.insert(policyQuotes).values({
            customerId: input.customerId,
            productId: input.productId,
            productName: p.name ?? null,
            sumInsured: String(input.coverageAmount),
            premiumAmount: String(annualPremium),
            totalPayable: String(annualPremium),
            status: "pending",
            validUntil,
            metadata: { quoteRef, source: "insuranceWorkflows.getQuote", pricing: pricingProvenance },
          }).returning();
          quoteRow = q;
          await persistRatingStages(tx, q.id, ratingResult!.stages);
        });
      } else {
        const [q] = await db.insert(policyQuotes).values({
          customerId: input.customerId,
          productId: input.productId,
          productName: p.name ?? null,
          sumInsured: String(input.coverageAmount),
          premiumAmount: String(annualPremium),
          totalPayable: String(annualPremium),
          status: "pending",
          validUntil,
          metadata: { quoteRef, source: "insuranceWorkflows.getQuote", pricing: pricingProvenance },
        }).returning();
        quoteRow = q;
      }

      await emitFluvioEvent(db, "policy-events", {
        eventType: "policy.quote_generated",
        quoteRef,
        quoteId: quoteRow.id,
        customerId: input.customerId,
        productId: input.productId,
        annualPremium,
      });

      return { quoteRef, quoteId: quoteRow.id, annualPremium, product: p, validUntil: validUntil.toISOString() };
    }),

  /** PH-2: Bind a policy (convert quote to active policy) */
  bindPolicy: financialProcedure
    .input(z.object({
      quoteRef: z.string(),
      productId: z.number(),
      customerId: z.number(),
      // L-wave (L-P-4, 2026-09-19): agentId/brokerId are no longer accepted
      // from the caller — they are derived server-side from the consumed
      // quote (agentId) and the caller's own broker record (brokerId).
      // sumInsured/annualPremium are DERIVED from the quote; a caller may
      // still assert them, and any mismatch with the recorded quote is
      // rejected (ghost-premium/ghost-sum bind is impossible).
      sumInsured: z.number().optional(),
      annualPremium: z.number().optional(),
      startDate: z.string(),
      beneficiaries: z.array(z.object({
        name: z.string(),
        relationship: z.string(),
        percentage: z.number(),
      })).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // L-wave (L-P-4, 2026-09-19): identity binding — a non-staff caller can
      // only bind a policy to THEMSELVES. Staff (admin/supervisor) retain the
      // servicing path; every bind is audited with the caller identity.
      if (!isStaff(ctx) && input.customerId !== ctx.user?.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You can only bind policies for your own customer account" });
      }

      // L-wave (L-P-4): resolve the quoteRef to a REAL persisted quote
      // (policy_quotes.metadata->>'quoteRef'). Unknown refs are rejected —
      // previously the ref was never looked up at all.
      const [quote] = await db.select().from(policyQuotes)
        .where(sql`${policyQuotes.metadata}::jsonb ->> 'quoteRef' = ${input.quoteRef}`)
        .limit(1);
      if (!quote) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Unknown quoteRef '${input.quoteRef}' — bind requires a real, unconsumed quote` });
      }
      if (quote.customerId !== input.customerId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `QUOTE_OWNERSHIP: quote '${input.quoteRef}' does not belong to customer ${input.customerId}`,
        });
      }
      if (quote.status !== "pending") {
        throw new TRPCError({ code: "CONFLICT", message: `QUOTE_CONSUMED: quote '${input.quoteRef}' is no longer pending (status: ${quote.status})` });
      }
      if (quote.validUntil && new Date(quote.validUntil) < new Date()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Quote '${input.quoteRef}' has expired` });
      }

      // Premium and sum insured come from the QUOTE, never the caller.
      const quoteSumInsured = Number(quote.sumInsured ?? NaN);
      const quotePremium = Number(quote.premiumAmount ?? NaN);
      if (!Number.isFinite(quoteSumInsured) || quoteSumInsured <= 0 || !Number.isFinite(quotePremium) || quotePremium <= 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Quote '${input.quoteRef}' has no recorded sumInsured/premium — refusing to bind (fail-closed for funds)`,
        });
      }
      if (input.sumInsured !== undefined && input.sumInsured !== quoteSumInsured) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `sumInsured mismatch: quote recorded ${quoteSumInsured}, caller asserted ${input.sumInsured}`,
        });
      }
      if (input.annualPremium !== undefined && input.annualPremium !== quotePremium) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `annualPremium mismatch: quote recorded ${quotePremium}, caller asserted ${input.annualPremium}`,
        });
      }

      // W25 (2026-12-04): TIERED AUTO-BIND AUTHORITY + PRICING GOVERNANCE.
      // Replaces the flat ₦50M cap with caller-role-based limits:
      //   agent/broker/junior → ₦250k
      //   senior_underwriter  → ₦2m
      //   chief_underwriter   → no limit
      //   member/unauthorised → 0 (always requires UW approval)
      // Pricing deviation from rating-engine output requires a sign-off row.
      const bindProductId = quote.productId ?? input.productId;
      const autoBind = await resolveAutoBindAuthority(db, ctx);

      // ── Pricing governance gate ─────────────────────────────────────────
      const ratingEnginePremium = Number((quote.metadata as Record<string, unknown>)?.pricing?.ratingEnginePremium ?? NaN);
      if (Number.isFinite(ratingEnginePremium) && Math.abs(quotePremium - ratingEnginePremium) > 0.01) {
        const [signoff] = await db
          .select()
          .from(pricingOverrideSignoffs)
          .where(eq(pricingOverrideSignoffs.quoteId, quote.id))
          .limit(1);
        if (!signoff) {
          await db.insert(auditLog).values({
            action: "BIND_PRICING_DEVIATION_DENIED",
            resource: "policy_quote",
            resourceId: String(quote.id),
            agentId: ctx.user?.id ?? null,
            status: "failure",
            metadata: {
              quoteRef: input.quoteRef,
              quotePremium,
              ratingEnginePremium,
              deviationPct: ((quotePremium - ratingEnginePremium) / ratingEnginePremium * 100).toFixed(2),
              reason: "Premium deviates from rating-engine output and no pricing override sign-off exists",
            },
            createdAt: new Date(),
          });
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              `PRICING_GOVERNANCE: quote premium ₦${quotePremium.toLocaleString()} deviates from the rating-engine output ` +
              `(₦${ratingEnginePremium.toLocaleString()}) — a pricing override sign-off is required before bind. ` +
              `Refer to underwriting for premium approval.`,
          });
        }
      }

      // ── Underwriting authority gate ─────────────────────────────────────
      const [uwApproval] = await db
        .select({ id: underwritingApplications.id })
        .from(underwritingApplications)
        .where(
          and(
            eq(underwritingApplications.customerId, input.customerId),
            eq(underwritingApplications.productId, bindProductId),
            eq(underwritingApplications.status, "approved")
          )
        )
        .limit(1);
      if (!uwApproval) {
        if (quoteSumInsured > autoBind.maxSumInsured) {
          await db.insert(underwritingApplications).values({
            applicationRef: `UW-REF-BIND-${input.quoteRef}`,
            customerId: input.customerId,
            productId: bindProductId,
            sumInsured: String(quoteSumInsured),
            status: "referred",
            riskCategory: "referred",
            conditions: [
              `bindPolicy authority cap: sum insured ₦${quoteSumInsured.toLocaleString()} exceeds the ₦${autoBind.maxSumInsured.toLocaleString()} auto-bind limit for ${autoBind.tier} — underwriter review required`,
            ],
            decisionAt: new Date(),
          });
          await db.insert(auditLog).values({
            action: "BIND_AUTHORITY_DENIED",
            resource: "underwriting_application",
            resourceId: `UW-REF-BIND-${input.quoteRef}`,
            agentId: ctx.user?.id ?? null,
            status: "failure",
            metadata: {
              quoteRef: input.quoteRef,
              sumInsured: quoteSumInsured,
              callerTier: autoBind.tier,
              maxAllowed: autoBind.maxSumInsured,
              reason: `Auto-bind limit exceeded for ${autoBind.tier}`,
            },
            createdAt: new Date(),
          });
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              `UNDERWRITING_AUTHORITY: sum insured ₦${quoteSumInsured.toLocaleString()} exceeds your ` +
              `${autoBind.tier} auto-bind limit (₦${autoBind.maxSumInsured.toLocaleString()}). ` +
              `This application is referred to an underwriter.`,
          });
        }
        const uw = await runUnderwritingCheck({
          customerId: input.customerId,
          productId: bindProductId,
          sumInsured: quoteSumInsured,
        });
        if (!uw.approved) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              `UNDERWRITING_REQUIRED: this quote cannot bind without an approved underwriting decision ` +
              `(decision: ${uw.riskCategory}${uw.declineReason ? ` — ${uw.declineReason}` : ""}). ` +
              `The application has been recorded for underwriting review.`,
          });
        }
      }

      // 2026-12-01 (W10-A): PRODUCT ROLLOUT GATE. Products must be in
      // pilot|active state before any bind. Pilot products carry caps
      // (max policies + max sum insured) enforced here. Suspended/retired
      // products block NEW binds (existing policies unaffected).
      // This is the ONLY enforcement point — no parallel path.
      const quoteSumInsuredKobo = nairaToKobo(quoteSumInsured);
      await assertRolloutGate(db, bindProductId, quoteSumInsuredKobo);

      // brokerId derives from the caller's OWN active broker record (never
      // caller-supplied); agentId from the quote.
      const [callerBroker] = ctx.user?.id != null
        ? await db.select({ id: brokers.id }).from(brokers)
            .where(and(eq(brokers.userId, ctx.user.id), eq(brokers.isActive, true))).limit(1)
        : [undefined];
      const derivedBrokerId = callerBroker?.id ?? null;
      const derivedAgentId = quote.agentId ?? null;

      // I-wave (AB-22a, 2026-09): policy numbers were
      // `POL-${Date.now()}-${customerId}` — fully predictable (enumerable
      // policy IDs, customer linkage leaked). The "POL-" prefix is the only
      // format contract downstream code/tests rely on; the body is now
      // CSPRNG-random (8 bytes → 16 hex chars, 64 bits of entropy) with a
      // millisecond component retained ONLY for human sortability, never as
      // the uniqueness/entropy source. Uniqueness stays DB-enforced
      // (policy_number_key); a collision retries once with fresh entropy.
      const genPolicyNumber = () =>
        `POL-${Date.now().toString(36).toUpperCase()}-${crypto
          .randomBytes(8)
          .toString("hex")
          .toUpperCase()}`;

      const startDate = new Date(input.startDate);
      const endDate = new Date(startDate);
      endDate.setFullYear(endDate.getFullYear() + 1);

      // 2026-11-30 (W5-A item 1b): coverageType was hardcoded "life" for
      // EVERY bound policy (underwriting-audit §1.2.3 — corrupted LoB
      // analytics and any coverage-type-keyed rating downstream). It now
      // comes from the product row; a missing product fails closed (a
      // policy never silently binds with the wrong coverage type).
      const [bindProduct] = await db
        .select({ coverageType: insuranceProducts.coverageType })
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, bindProductId))
        .limit(1);
      if (!bindProduct) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Quote '${input.quoteRef}' references product ${bindProductId} which no longer exists — refusing to bind`,
        });
      }

      const policyValues = (policyNumber: string) => ({
        policyNumber,
        productId: bindProductId,
        customerId: input.customerId,
        agentId: derivedAgentId,
        brokerId: derivedBrokerId,
        status: "bound" as const,
        coverageType: bindProduct.coverageType,
        sumInsured: String(quoteSumInsured),
        annualPremium: String(quotePremium),
        startDate,
        endDate,
        renewalDate: endDate,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      let policyNumber = genPolicyNumber();
      let policy: typeof policies.$inferSelect | undefined;
      // L-wave (L-P-4, 2026-09-19): quote consume + policy insert are ATOMIC.
      // The quote is claimed with a guarded UPDATE (pending → converted,
      // bound to the owning customer) in the SAME transaction as the policy
      // insert — a concurrent/duplicate bind gets zero rows and the whole
      // bind fails with QUOTE_CONSUMED (journey-activities.ts pattern).
      try {
        policy = await db.transaction(async (tx) => {
          const claimed = await tx
            .update(policyQuotes)
            .set({ status: "converted", updatedAt: new Date() })
            .where(
              and(
                eq(policyQuotes.id, quote.id),
                eq(policyQuotes.customerId, input.customerId),
                eq(policyQuotes.status, "pending")
              )
            )
            .returning({ id: policyQuotes.id });
          if (!claimed[0]) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `QUOTE_CONSUMED: quote '${input.quoteRef}' is no longer pending for this customer — concurrent, duplicate, or cross-customer use rejected`,
            });
          }
          const [p] = await tx.insert(policies).values(policyValues(policyNumber)).returning();
          return p;
        });
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        const pgCode =
          (err as { code?: string; cause?: { code?: string } })?.code ??
          (err as { cause?: { code?: string } })?.cause?.code;
        if (pgCode !== "23505") throw err;
        policyNumber = genPolicyNumber();
        policy = await db.transaction(async (tx) => {
          const claimed = await tx
            .update(policyQuotes)
            .set({ status: "converted", updatedAt: new Date() })
            .where(
              and(
                eq(policyQuotes.id, quote.id),
                eq(policyQuotes.customerId, input.customerId),
                eq(policyQuotes.status, "pending")
              )
            )
            .returning({ id: policyQuotes.id });
          if (!claimed[0]) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `QUOTE_CONSUMED: quote '${input.quoteRef}' is no longer pending for this customer — concurrent, duplicate, or cross-customer use rejected`,
            });
          }
          const [p] = await tx.insert(policies).values(policyValues(policyNumber)).returning();
          return p;
        });
      }

      // Insert beneficiaries
      if (input.beneficiaries?.length) {
        await db.insert(beneficiaries).values(
          input.beneficiaries.map(b => ({
            policyId: policy.id,
            name: b.name,
            relationship: b.relationship,
            percentage: String(b.percentage),
          }))
        );
      }

      // Record workflow event
      await db.insert(policyWorkflowEvents).values({
        policyId: policy.id,
        eventType: "policy.bound",
        fromStatus: "quoted",
        toStatus: "bound",
        triggeredBy: ctx.user?.id ?? undefined,
        payload: { quoteRef: input.quoteRef },
      });

      await emitFluvioEvent(db, "policy-events", { eventType: "policy.bound", policyId: policy.id, policyNumber });
      await emitAuditLog(db, "POLICY_BOUND", "policy", policy.id, ctx.user?.id, { policyNumber });

      return { policy, policyNumber };
    }),

  /** PH-3: Pay premium via TigerBeetle */
  payPremium: financialProcedure
    .input(z.object({
      policyId: z.number(),
      amount: z.number(),
      paymentMethod: z.string(),
      channel: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      if (!["bound", "active"].includes(policy.status ?? "")) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Policy status '${policy.status}' does not allow premium payment` });
      }
      if (!Number.isFinite(input.amount) || input.amount <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "amount must be a positive number" });
      }

      // INS-10: validate the amount against the premium due. Underpayment is
      // recorded on the partial-payment ledger but must NOT activate the
      // policy; overpayment beyond the annual premium is refused (fail-closed
      // for funds) rather than silently kept.
      const premiumDue = Number(policy.annualPremium ?? 0);
      const priorPaidRows = await db.select({ total: sum(premiumPayments.amount) })
        .from(premiumPayments)
        .where(and(eq(premiumPayments.policyId, input.policyId), inArray(premiumPayments.status, ["completed", "partial"])));
      const alreadyPaid = Number(priorPaidRows[0]?.total ?? 0);
      const outstanding = Math.max(0, premiumDue - alreadyPaid);

      // INS-10: deterministic, idempotent payment reference — a client retry
      // converges on the same ref instead of minting a duplicate transfer.
      // Partial payments key on the amount so distinct instalments each get
      // their own ledger row while a retried instalment replays. The replay
      // check runs BEFORE the fully-paid guard so a legitimate retry of the
      // final payment replays instead of erroring.
      const baseRef = `PAY-${input.policyId}-PREMIUM`;
      const isPartial = outstanding > 0 && input.amount < outstanding && policy.status === "bound";
      const paymentRef = isPartial ? `${baseRef}-PARTIAL-${Math.round(input.amount * 100)}` : baseRef;
      const existing = await db.select().from(premiumPayments)
        .where(eq(premiumPayments.paymentReference, paymentRef)).limit(1);
      if (existing.length > 0) {
        const prev = existing[0]!;
        if (Number(prev.amount) !== input.amount) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Payment reference already used with a different amount; refusing to re-execute",
          });
        }
        return { payment: prev, tigerBeetleRef: prev.tigerBeetleRef, idempotent: true, partial: isPartial, outstandingPremium: outstanding };
      }

      if (outstanding <= 0) {
        throw new TRPCError({ code: "CONFLICT", message: "Premium already paid in full" });
      }
      if (input.amount > outstanding) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `amount ${input.amount} exceeds outstanding premium ${outstanding} (annualPremium ${premiumDue}, already paid ${alreadyPaid})`,
        });
      }

      // 2026-11-30 (W3-B, TB compensation sweep): TB leg first (committed),
      // then the payment row + activation inside withTbCompensation (PAY-1
      // pattern) — a PG failure posts the reversal, no orphan premium
      // credit. Exact kobo (was float *100); the dead `tbResult ? ... :
      // "pending"` branch is gone (tbCreateTransfer throws, never null).
      const tbReq = {
        debitAccountId: `customer-${input.policyId}`,
        creditAccountId: "insurer-premium-pool",
        amount: nairaToKobo(input.amount),
        ref: paymentRef,
        txType: "premium_payment",
      };
      const tbResult = await tbCreateTransfer({ ...tbReq });

      // 2026-11-30 (W4-A item 2): the closure is now a real PG transaction
      // (payment row + activation + GL outbox intent commit ATOMICALLY) and
      // enqueues the premium_receipt GL posting (TB→GL bridge; idempotent
      // on the payment ref).
      const payment = await withTbCompensation("insuranceWorkflows.payPremium", tbReq, () => db.transaction(async (tx) => {
        const [row] = await tx.insert(premiumPayments).values({
          policyId: input.policyId,
          paymentReference: paymentRef,
          amount: String(input.amount),
          currency: "NGN",
          paymentDate: new Date(),
          paymentMethod: input.paymentMethod,
          channel: input.channel ?? "web",
          status: isPartial ? "partial" : "completed",
          tigerBeetleRef: tbResult?.id ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }).returning();

        // Activate policy only when the premium is fully covered (INS-10:
        // underpayment stays on the partial-payment ledger, no activation).
        if (!isPartial) {
          await tx.update(policies)
            .set({ status: "active", updatedAt: new Date() })
            .where(and(eq(policies.id, input.policyId), eq(policies.status, "bound")));
        }
        await enqueueGlPosting(tx, {
          tbRef: paymentRef,
          transferClass: "premium_receipt",
          amountKobo: tbReq.amount,
          memo: `premium payment policy ${input.policyId}`,
        });
        // 2026-12-03 W21: outbox insert (throwing) inside tx — replaces the
        // post-commit best-effort emitFluvioEvent that silently dropped events.
        await enqueueOutboxEvent(tx, {
          aggregateId: String(input.policyId),
          aggregateType: "policy",
          eventType: isPartial ? "payment.premium_partial" : "payment.premium_paid",
          topic: "payment-events",
          payload: {
            eventType: isPartial ? "payment.premium_partial" : "payment.premium_paid",
            policyId: input.policyId,
            amount: input.amount,
            paymentRef,
          },
        });
        return row;
      }));

      return { payment, tigerBeetleRef: tbResult?.id, partial: isPartial, outstandingPremium: outstanding };
    }),

  /** PH-4: File a claim */
  fileClaim: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      claimType: z.string(),
      incidentDate: z.string(),
      claimedAmount: z.number(),
      incidentDescription: z.string(),
      documents: z.array(z.string()).optional(),
      // 2026-12-02 W18: web-path replay dedup, reuses W15 claims.dedupKey
      dedupKey: z.string().min(16).max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const policy = await db.select().from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);
      if (!policy.length) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      if (policy[0].status !== "active") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Policy is not active" });
      }

      // INS-1/2: re-check the policy period — an active policy past endDate +
      // grace lapses on the spot (fail-closed, no sweeper dependency), and the
      // incident must fall inside [startDate, min(endDate, now)].
      const incidentDate = new Date(input.incidentDate);
      const lifecycle = await getOrInitLifecycle(db, input.policyId);
      const windowError = validateIncidentWindow(policy[0], incidentDate);
      if (windowError) throw new TRPCError({ code: "BAD_REQUEST", message: windowError });
      const waitingError = await validateWaitingPeriod(db, policy[0], incidentDate);
      if (waitingError) throw new TRPCError({ code: "BAD_REQUEST", message: waitingError });
      if (policy[0].endDate) {
        const graceDays = lifecycle.gracePeriodDays ?? 30;
        if (Date.now() > policy[0].endDate.getTime() + graceDays * 86_400_000) {
          await db.update(policies).set({ status: "lapsed", updatedAt: new Date() })
            .where(and(eq(policies.id, input.policyId), eq(policies.status, "active")));
          throw new TRPCError({ code: "BAD_REQUEST", message: "Policy period has ended (policy lapsed)" });
        }
      }

      // INS-8: claims filed inside the grace window are placed on hold; the
      // recorded arrears are offset at settlement.
      const graceHold = isInGracePeriod(policy[0], lifecycle);
      const arrearsAtFiling = graceHold ? Number(lifecycle.arrearsAmount ?? 0) : 0;

      // AB-7: IDOR guard — the caller must OWN the policy (or be staff).
      // Staff roles per keycloak.ts mapKeycloakRole: "admin" | "supervisor".
      const isStaff = ctx.user?.role === "admin" || ctx.user?.role === "supervisor";
      if (!isStaff && policy[0].customerId !== ctx.user?.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You can only file claims against your own policies" });
      }

      // AB-7: claimedAmount is validated server-side against the policy
      // schedule (sum insured), not trusted from the client.
      const sumInsured = Number(policy[0].sumInsured);
      if (!(input.claimedAmount > 0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "claimedAmount must be positive" });
      }
      if (Number.isFinite(sumInsured) && input.claimedAmount > sumInsured) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "claimedAmount exceeds policy sum insured" });
      }

      // INS-4: duplicate-claim dedup — exact (policyId, incidentDate,
      // claimType) plus a fuzzy match on claimedAmount within ±1%. Rejected /
      // closed claims release the key so a legitimate re-file is not blocked.
      const duplicates = await db.select({
        id: claims.id,
        claimNumber: claims.claimNumber,
        claimedAmount: claims.claimedAmount,
      }).from(claims).where(and(
        eq(claims.policyId, input.policyId),
        eq(claims.incidentDate, incidentDate),
        eq(claims.claimType, input.claimType),
        inArray(claims.status, ["submitted", "under_review", "investigation", "approved", "partially_approved", "paid", "appealed", "escalated"]),
      )).limit(5);
      const fuzzy = duplicates.find(d =>
        Math.abs(Number(d.claimedAmount) - input.claimedAmount) <= Math.max(0.01 * input.claimedAmount, 0.01));
      if (fuzzy) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Duplicate claim: ${fuzzy.claimNumber} already covers policy ${input.policyId} for incident ${incidentDate.toISOString()} (${input.claimType})`,
        });
      }

      // AB-7: document-hash dedup — the same document bytes must not be
      // reusable across claims. Fail-closed on storage error.
      const docHashes = (input.documents ?? []).map(d =>
        crypto.createHash("sha256").update(String(d)).digest("hex")
      );
      // 2026-09-19 (P-wave, perf hotspot #9): was a per-hash SELECT loop
      // (N+1 — one round-trip per document); now ONE batched inArray query.
      // Behavior identical: any previously-seen hash rejects the claim.
      if (docHashes.length > 0) {
        const dupes = await db.select({ id: claimDocumentHashes.id })
          .from(claimDocumentHashes)
          .where(inArray(claimDocumentHashes.docHash, docHashes))
          .limit(1);
        if (dupes.length) {
          throw new TRPCError({ code: "CONFLICT", message: "A submitted document was already used in another claim" });
        }
      }

      // AB-7: unpredictable claim number (CSPRNG), not timestamp+policyId.
      const claimNumber = `CLM-${crypto.randomBytes(12).toString("hex").toUpperCase()}`;

      // 2026-12-03 W21: atomic claim filing — claim insert + workflow event +
      // document hashes + outbox + audit in ONE drizzle transaction. Previously
      // the event emission was best-effort AFTER the DB commit.
      const { claim, idempotent } = await db.transaction(async (tx) => {
        let localClaim: typeof claims.$inferSelect;
        let localIdempotent = false;

        if (input.dedupKey) {
          const inserted = await tx.insert(claims).values({
            claimNumber,
            policyId: input.policyId,
            claimantId: policy[0].customerId,
            status: "submitted",
            claimType: input.claimType,
            incidentDate,
            metadata: graceHold ? { graceHold: true, arrearsAtFiling } : null,
            reportedDate: new Date(),
            claimedAmount: String(input.claimedAmount),
            incidentDescription: input.incidentDescription,
            documents: input.documents ?? [],
            dedupKey: input.dedupKey,
            createdAt: new Date(),
            updatedAt: new Date(),
          }).onConflictDoNothing({ target: claims.dedupKey }).returning();

          if (inserted.length === 0) {
            const [winner] = await tx.select().from(claims)
              .where(eq(claims.dedupKey, input.dedupKey)).limit(1);
            if (!winner) {
              throw new TRPCError({
                code: "INTERNAL_SERVER_ERROR",
                message: "Idempotency race lost but winning row not found",
              });
            }
            localClaim = winner;
            localIdempotent = true;
          } else {
            localClaim = inserted[0];
          }
        } else {
          const [inserted] = await tx.insert(claims).values({
            claimNumber,
            policyId: input.policyId,
            claimantId: policy[0].customerId,
            status: "submitted",
            claimType: input.claimType,
            incidentDate,
            metadata: graceHold ? { graceHold: true, arrearsAtFiling } : null,
            reportedDate: new Date(),
            claimedAmount: String(input.claimedAmount),
            incidentDescription: input.incidentDescription,
            documents: input.documents ?? [],
            createdAt: new Date(),
            updatedAt: new Date(),
          }).returning();
          localClaim = inserted;
        }

        if (!localIdempotent) {
          await tx.insert(claimWorkflowEvents).values({
            claimId: localClaim.id,
            eventType: "claim.submitted",
            toStatus: "submitted",
            triggeredBy: ctx.user?.id ?? undefined,
            payload: { claimNumber },
          });

          if (docHashes.length > 0) {
            await tx.insert(claimDocumentHashes)
              .values(docHashes.map(h => ({ claimId: localClaim.id, docHash: h })))
              .onConflictDoNothing();
          }

          // 2026-12-03 W21: outbox insert (throwing) inside tx.
          await enqueueOutboxEvent(tx, {
            aggregateId: String(localClaim.id),
            aggregateType: "claim",
            eventType: "claim.submitted",
            topic: "claims-events",
            payload: { eventType: "claim.submitted", claimId: localClaim.id, claimNumber },
          });

          // 2026-12-03 W21: audit log throws inside tx.
          await tx.insert(auditLog).values({
            action: "CLAIM_FILED",
            resource: "claim",
            resourceId: String(localClaim.id),
            agentId: ctx.user?.id ?? null,
            metadata: { claimNumber, userId: ctx.user?.id ?? null },
            createdAt: new Date(),
          });
        }

        return { claim: localClaim, idempotent: localIdempotent };
      });

      // 2026-12-02 W15: fire-and-flag intake AI + STP (non-blocking).
      // AI down -> human queue + flag, filing still succeeds (spec principle 5).
      if (!idempotent) {
        void (async () => {
          try {
            await runClaimIntakeAi(db, claim.id);
            await applyStpDecision(db, claim.id);
          } catch (err) {
            console.error(`[claimIntakeAi] fire-and-flag failed for claim ${claim.id}:`, err);
          }
        })();
      }

      return { claim, claimNumber };
    }),

  /** PH-5: Request policy renewal */
  requestRenewal: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      isAutoRenewal: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      // INS-11: only live policies can be renewed — never cancelled/expired ones.
      if (!["active", "bound"].includes(policy.status ?? "")) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Policy status '${policy.status}' cannot be renewed` });
      }

      // INS-11: duplicate-renewal guard — one open renewal per policy.
      const existing = await db.select({ id: policyRenewals.id }).from(policyRenewals)
        .where(and(eq(policyRenewals.originalPolicyId, input.policyId), eq(policyRenewals.status, "pending")))
        .limit(1);
      if (existing.length > 0) {
        throw new TRPCError({ code: "CONFLICT", message: `An open renewal already exists for policy ${input.policyId}` });
      }

      // 2026-12-03 W21: atomic renewal request — insert + outbox in ONE tx.
      const [renewal] = await db.transaction(async (tx) => {
        const [row] = await tx.insert(policyRenewals).values({
          originalPolicyId: input.policyId,
          renewalDueDate: policy.endDate ?? new Date(),
          renewalPremium: policy.annualPremium,
          isAutoRenewal: input.isAutoRenewal ?? false,
          status: "pending",
          createdAt: new Date(),
          updatedAt: new Date(),
        }).returning();
        await enqueueOutboxEvent(tx, {
          aggregateId: String(input.policyId),
          aggregateType: "policy",
          eventType: "policy.renewal_requested",
          topic: "policy-events",
          payload: { eventType: "policy.renewal_requested", policyId: input.policyId },
        });
        return [row];
      });
      return { renewal };
    }),

  /** PH-5b: Pay for a pending renewal and atomically roll the policy term (INS-11) */
  payRenewal: protectedProcedure
    .input(z.object({
      renewalId: z.number().int().positive(),
      amount: z.number().positive(),
      paymentMethod: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [renewal] = await db.select().from(policyRenewals)
        .where(eq(policyRenewals.id, input.renewalId)).limit(1);
      if (!renewal) throw new TRPCError({ code: "NOT_FOUND", message: "Renewal not found" });
      if (renewal.status !== "pending") {
        // Idempotent replay: a completed renewal returns its durable state.
        if (renewal.status === "completed") return { renewal, idempotent: true };
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Renewal status '${renewal.status}' cannot be paid` });
      }

      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, renewal.originalPolicyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      if (!["active", "bound", "lapsed"].includes(policy.status ?? "")) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Policy status '${policy.status}' cannot be renewed` });
      }
      const premiumDue = Number(renewal.renewalPremium ?? policy.annualPremium ?? 0);
      if (input.amount < premiumDue) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Renewal payment ${input.amount} is below renewal premium ${premiumDue}` });
      }

      const paymentRef = `PAY-RENEWAL-${input.renewalId}`;
      // 2026-11-30 (W3-B, TB compensation sweep): same PAY-1 wrapping as
      // payPremium/settleClaimPayment — the term-roll transaction below is
      // compensated if it fails after the committed TB leg. Exact kobo.
      const tbReq = {
        debitAccountId: `customer-${policy.customerId}`,
        creditAccountId: "insurer-premium-pool",
        amount: nairaToKobo(input.amount),
        ref: paymentRef,
        txType: "premium_payment",
      };
      const tbResult = await tbCreateTransfer({ ...tbReq });

      // Atomic term roll: new start = old endDate (no coverage gap/overlap),
      // one idempotent payment row, and the renewal completed — all-or-nothing.
      const oldEnd = policy.endDate ?? new Date();
      const newEnd = new Date(oldEnd);
      newEnd.setFullYear(newEnd.getFullYear() + 1);
      await withTbCompensation("insuranceWorkflows.payRenewal", tbReq, () => db.transaction(async (tx) => {
        await tx.insert(premiumPayments).values({
          policyId: policy.id,
          paymentReference: paymentRef,
          amount: String(input.amount),
          currency: "NGN",
          paymentDate: new Date(),
          paymentMethod: input.paymentMethod,
          channel: "web",
          status: "completed", // tbCreateTransfer threw otherwise — never pending
          tigerBeetleRef: tbResult?.id ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        const rolled = await tx.update(policies).set({
          status: "active",
          startDate: oldEnd,
          endDate: newEnd,
          renewalDate: newEnd,
          updatedAt: new Date(),
        }).where(and(eq(policies.id, policy.id), inArray(policies.status, ["active", "bound", "lapsed"])))
          .returning({ id: policies.id });
        if (rolled.length === 0) {
          throw new TRPCError({ code: "CONFLICT", message: `Policy ${policy.id} is no longer renewable (concurrent status change)` });
        }
        await tx.update(policyRenewals).set({
          status: "completed",
          completedAt: new Date(),
          renewedPolicyId: policy.id,
          updatedAt: new Date(),
        }).where(and(eq(policyRenewals.id, input.renewalId), eq(policyRenewals.status, "pending")));
        // A renewed lapsed policy restarts clean: arrears settled by the
        // renewal payment, lifecycle row reset for the new term.
        await tx.insert(policyLifecycleStates).values({ policyId: policy.id })
          .onConflictDoUpdate({
            target: policyLifecycleStates.policyId,
            set: { lapsedAt: null, expiredAt: null, arrearsAmount: "0", updatedAt: new Date() },
          });
        // 2026-11-30 (W4-A item 2): renewal premium is a premium_receipt —
        // GL intent enqueued atomically with the term-roll transaction.
        await enqueueGlPosting(tx, {
          tbRef: paymentRef,
          transferClass: "premium_receipt",
          amountKobo: tbReq.amount,
          memo: `renewal premium policy ${policy.id}`,
        });
        // 2026-12-03 W21: outbox + audit inside tx — replaces post-commit
        // best-effort emitFluvioEvent / emitAuditLog.
        await enqueueOutboxEvent(tx, {
          aggregateId: String(policy.id),
          aggregateType: "policy",
          eventType: "policy.renewed",
          topic: "policy-events",
          payload: {
            eventType: "policy.renewed",
            policyId: policy.id,
            renewalId: input.renewalId,
            newStartDate: oldEnd.toISOString(),
            newEndDate: newEnd.toISOString(),
          },
        });
        await tx.insert(auditLog).values({
          action: "POLICY_RENEWED",
          resource: "policy",
          resourceId: String(policy.id),
          agentId: ctx.user?.id ?? null,
          metadata: { renewalId: input.renewalId, userId: ctx.user?.id ?? null },
          createdAt: new Date(),
        });
      }));

      return { success: true, newStartDate: oldEnd, newEndDate: newEnd, tigerBeetleRef: tbResult?.id ?? null };
    }),

  /** PH-6: Cancel a policy */
  cancelPolicy: financialProcedure
    .input(z.object({
      policyId: z.number(),
      reason: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });

      // INS-12: ownership check — the policyholder (or an admin) cancels; a
      // third party cannot cancel someone else's cover.
      const isOwner = ctx.user?.id != null && policy.customerId === ctx.user.id;
      const isAdmin = (ctx.user as { role?: string } | undefined)?.role === "admin";
      if (!isOwner && !isAdmin) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the policyholder or an admin can cancel this policy" });
      }

      // INS-12: open-claims hold — a policy with claims still in flight cannot
      // be cancelled out from under its adjudication.
      const openClaims = await db.select({ id: claims.id }).from(claims)
        .where(and(
          eq(claims.policyId, input.policyId),
          inArray(claims.status, ["submitted", "under_review", "investigation", "approved", "partially_approved", "appealed", "escalated"]),
        )).limit(1);
      if (openClaims.length > 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Policy has open claim(s) (e.g. claim ${openClaims[0]!.id}); resolve them before cancellation`,
        });
      }

      // INS-12: server-side effective date (never caller-supplied/backdatable).
      const effectiveDate = new Date();

      // INS-12: state guard applied atomically FIRST — only bound/active/
      // lapsed policies can transition to cancelled, and a concurrent cancel
      // loses the race BEFORE any refund money can move (fail-closed for
      // funds: a lost race can never double-refund).
      const cancelled = await db.update(policies).set({
        status: "cancelled",
        cancellationDate: effectiveDate,
        cancellationReason: input.reason,
        updatedAt: effectiveDate,
      }).where(and(
        eq(policies.id, input.policyId),
        inArray(policies.status, [...CANCELLABLE_POLICY_STATUSES]),
      )).returning({ id: policies.id });
      if (cancelled.length === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Policy ${input.policyId} cannot be cancelled from status '${policy.status}'`,
        });
      }

      // 2026-11-30 (W3-A, bizrules-audit HIGH items 3/9): refund is now
      // PRO-RATA on unearned premium (was: 100% inside the cooling-off
      // window, ₦0 outside — a mid-term cancellation forfeited all unearned
      // premium). Documented choices:
      //   * PRO-RATA temporis (not short-rate) — consistent with the
      //     platform's own UPR math in naicomReporting.earnedInPeriod.
      //   * Cooling-off (within COOLING_OFF_DAYS of inception) keeps the
      //     FULL refund — consumer-protection override, unchanged.
      //   * Claims-paid clawback: premium already consumed by PAID claims
      //     is netted against the refund (never a double payment).
      //   * Exact integer-kobo math (server/lib/moneyKobo.ts) — no floats.
      //   * FAIL-CLOSED: paid premium exists but policy dates are
      //     missing/inverted → PRECONDITION_FAILED, never a silent guess.
      const paidRows = await db.select({ total: sum(premiumPayments.amount) })
        .from(premiumPayments)
        .where(and(eq(premiumPayments.policyId, input.policyId), eq(premiumPayments.status, "completed")));
      const totalPaidKobo = nairaToKobo(paidRows[0]?.total ?? "0");
      const withinCoolingOff = policy.startDate != null &&
        effectiveDate.getTime() <= policy.startDate.getTime() + COOLING_OFF_DAYS * 86_400_000;

      let refundKobo = 0;
      let refundBasis: "none" | "cooling_off_full" | "pro_rata_unearned" = "none";
      if (totalPaidKobo > 0) {
        if (withinCoolingOff) {
          refundKobo = totalPaidKobo;
          refundBasis = "cooling_off_full";
        } else {
          if (policy.startDate == null || policy.endDate == null ||
              policy.endDate.getTime() <= policy.startDate.getTime()) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                `Policy ${input.policyId} has paid premium (${koboToNaira(totalPaidKobo)} NGN) but ` +
                "missing/inverted start/end dates — pro-rata refund cannot be computed (fail-closed)",
            });
          }
          const totalDays = wholeDaysBetween(policy.startDate, policy.endDate);
          const usedDays = Math.min(
            Math.max(wholeDaysBetween(policy.startDate, effectiveDate), 0),
            totalDays,
          );
          refundKobo = proRataKobo(totalPaidKobo, totalDays - usedDays, totalDays);
          refundBasis = "pro_rata_unearned";
        }
      }

      // Claims-paid clawback against the refund (mid-term cancel with paid
      // claims: the insurer has already delivered cover value via claims).
      const paidClaimRows = await db.select({ total: sum(claims.paidAmount) })
        .from(claims)
        .where(and(eq(claims.policyId, input.policyId), eq(claims.status, "paid")));
      const claimsPaidKobo = nairaToKobo(paidClaimRows[0]?.total ?? "0");
      const clawedBackKobo = Math.min(refundKobo, claimsPaidKobo);
      const refundAfterClawbackKobo = refundKobo - clawedBackKobo;
      const refundAmount = Number(koboToNaira(refundAfterClawbackKobo));

      let refundTbRef: string | null = null;
      let refundTbReq: {
        debitAccountId: string; creditAccountId: string; amount: number;
        ref: string; txType: string;
      } | null = null;
      if (refundAfterClawbackKobo > 0) {
        refundTbReq = {
          debitAccountId: "insurer-premium-pool",
          creditAccountId: `customer-${policy.customerId}`,
          amount: refundAfterClawbackKobo, // exact integer kobo (was float *100)
          ref: `REFUND-COOLOFF-${input.policyId}`,
          txType: "premium_refund",
        };
        // 2026-11-30 (W4-A item 3 — the cancelled-unrefunded residual): the
        // INS-12 state flip above COMMITS before this refund leg (that
        // ordering is load-bearing — it makes a concurrent cancel lose the
        // race BEFORE money moves). If the refund transfer now fails, the
        // policy would be left cancelled-without-refund; the catch below
        // therefore RESTORES the prior status with a guarded update (only
        // from 'cancelled' at this exact effectiveDate — a concurrent
        // re-cancel or reinstate can't be clobbered), then rethrows
        // (fail-closed: the caller sees the error, no silent money gap).
        try {
          const tbResult = await tbCreateTransfer({ ...refundTbReq });
          refundTbRef = tbResult?.id ?? null;
        } catch (refundErr) {
          await db.update(policies).set({
            status: policy.status,
            cancellationDate: null,
            cancellationReason: null,
            updatedAt: new Date(),
          }).where(and(
            eq(policies.id, input.policyId),
            eq(policies.status, "cancelled"),
            eq(policies.cancellationDate, effectiveDate),
          ));
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: `Cancellation rolled back — refund transfer failed: ${(refundErr as Error).message}`,
          });
        }
      }

      // INS-12 + W3-A item 9: commission clawback quantum is the commission
      // ACTUALLY EARNED on the refunded premium at the policy's recorded
      // broker rate — previously BOTH fields were set to the FULL refund
      // (a ₦1M refund "clawed back" ₦1M from an agent who earned ₦50k).
      // Rate resolution (documented): the brokers row matching the selling
      // agent carries commissionRate (numeric(5,4) fraction); absent a row,
      // the platform's server-side default (DEFAULT_BROKER_COMMISSION_RATE,
      // the same rate broker registrations are defaulted to) applies.
      if (policy.agentId != null && refundAfterClawbackKobo > 0) {
        try {
          const [broker] = await db.select({ commissionRate: brokers.commissionRate })
            .from(brokers).where(eq(brokers.id, policy.agentId)).limit(1);
          const rateStr = broker?.commissionRate ?? DEFAULT_BROKER_COMMISSION_RATE;
          // numeric(5,4) fraction → integer basis points (exact at 4dp).
          const rateBps = Math.round(Number(rateStr) * 10_000);
          const originalCommissionKobo = proRataKobo(totalPaidKobo, rateBps, 10_000);
          const clawbackKobo = proRataKobo(refundAfterClawbackKobo, rateBps, 10_000);
          await db.insert(commissionClawbacks).values({
            reversalRequestId: input.policyId,
            agentId: policy.agentId,
            originalCommission: koboToNaira(originalCommissionKobo),
            clawbackAmount: koboToNaira(clawbackKobo),
            cascadeLevel: "agent",
            status: "pending",
          } as never);
        } catch {
          // Non-blocking: clawback machinery is reviewed via commissionClawback router.
        }
      }

      // 2026-11-30 (W4-A item 3): the cancellation's durable workflow record
      // is a DB-record-after-TB-transfer — wrapped so a failure here
      // compensates the committed refund (no unrecorded money movement).
      // The clawback insert above stays non-blocking by design (reviewed
      // via commissionClawback router).
      // 2026-12-03 W21: atomic cancel record — workflow event + outbox + audit
      // in ONE tx. Previously emitFluvioEvent/emitAuditLog were best-effort.
      const insertCancelRecord = async () => db.transaction(async (tx) => {
        await tx.insert(policyWorkflowEvents).values({
          policyId: input.policyId,
          eventType: "policy.cancelled",
          fromStatus: policy.status,
          toStatus: "cancelled",
          triggeredBy: ctx.user?.id ?? undefined,
          payload: { reason: input.reason, effectiveDate: effectiveDate.toISOString(), refundAmount, coolingOff: withinCoolingOff, refundBasis, claimsClawedBack: Number(koboToNaira(clawedBackKobo)) },
        });
        await enqueueOutboxEvent(tx, {
          aggregateId: String(input.policyId),
          aggregateType: "policy",
          eventType: "policy.cancelled",
          topic: "policy-events",
          payload: { eventType: "policy.cancelled", policyId: input.policyId, reason: input.reason },
        });
        await tx.insert(auditLog).values({
          action: "POLICY_CANCELLED",
          resource: "policy",
          resourceId: String(input.policyId),
          agentId: ctx.user?.id ?? null,
          metadata: {
            reason: input.reason, refundAmount, refundBasis, coolingOff: withinCoolingOff, refundTbRef,
            claimsClawedBack: Number(koboToNaira(clawedBackKobo)),
            userId: ctx.user?.id ?? null,
          },
          createdAt: new Date(),
        });
      });
      if (refundTbReq) {
        await withTbCompensation("insuranceWorkflows.cancelPolicy", refundTbReq, insertCancelRecord);
      } else {
        await insertCancelRecord();
      }

      // AB-10: refund-loop velocity detection (fire-and-forget; never blocks cancel).
      flagRefundLoopIfAbusive(db, { policyId: input.policyId, tenantId: ctx.user?.tenantId ?? null })
        .catch((e) => console.warn("[refundLoopDetection] flag failed:", e));
      return {
        success: true, effectiveDate, coolingOff: withinCoolingOff,
        refundAmount, refundBasis,
        claimsClawedBack: Number(koboToNaira(clawedBackKobo)),
        refundTbRef,
      };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // BROKER WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** BR-1: Register as broker */
  registerBroker: protectedProcedure
    .input(z.object({
      companyName: z.string(),
      licenseNumber: z.string(),
      licenseExpiry: z.string(),
      naicomRegNumber: z.string().optional(),
      contactEmail: z.string().email(),
      contactPhone: z.string(),
      address: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // L-wave (L-P-1, 2026-09-19): registration is PENDING — the broker is
      // created INACTIVE and only becomes active via approveBroker (admin
      // license-record review). commissionRate is SERVER-DEFAULTED, never
      // caller-set. NAICOM license live verification: the repo has NO NAICOM
      // registry integration (verified by grep, 2026-09-19), so the license
      // stays a pending-verification field gated at admin approval — no
      // fake registry call is made.
      const brokerCode = `BRK-${Date.now()}`;
      const [broker] = await db.insert(brokers).values({
        userId: ctx.user?.id ?? undefined,
        brokerCode,
        companyName: input.companyName,
        licenseNumber: input.licenseNumber,
        licenseExpiry: new Date(input.licenseExpiry),
        naicomRegNumber: input.naicomRegNumber ?? null,
        commissionRate: DEFAULT_BROKER_COMMISSION_RATE,
        contactEmail: input.contactEmail,
        contactPhone: input.contactPhone,
        address: input.address,
        isActive: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      await emitAuditLog(db, "BROKER_REGISTERED", "broker", broker.id, ctx.user?.id, {
        brokerCode, status: "pending_approval", naicomRegNumber: input.naicomRegNumber ?? null,
      });
      return { broker, brokerCode, status: "pending_approval" as const };
    }),

  /** BR-1b: Approve a pending broker (admin license-record review) — L-wave L-P-1 */
  approveBroker: protectedProcedure
    .input(z.object({
      brokerId: z.number().int().positive(),
      commissionRate: z.number().positive().max(1).optional(),
      reviewNotes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Admin-only approval (license-record review is a compliance function).
      if (callerRole(ctx) !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Broker approval is restricted to platform admins" });
      }
      // Approver identity must be verifiable for the audit trail (fail-closed).
      const approverSub = callerKeycloakSub(ctx, "approveBroker");

      const [broker] = await db.select().from(brokers).where(eq(brokers.id, input.brokerId)).limit(1);
      if (!broker) throw new TRPCError({ code: "NOT_FOUND", message: "Broker not found" });
      if (broker.isActive) {
        throw new TRPCError({ code: "CONFLICT", message: `Broker ${input.brokerId} is already active` });
      }
      // License-record review (honest scope): the license number + NAICOM
      // registration must be ON RECORD; live NAICOM registry verification is
      // NOT integrated in this repo (2026-09-19) and is disclosed as pending.
      if (!broker.licenseNumber || !broker.licenseExpiry) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Broker has no license record on file — cannot approve",
        });
      }
      if (new Date(broker.licenseExpiry) < new Date()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Broker license is expired — cannot approve" });
      }

      const [updated] = await db.update(brokers).set({
        isActive: true,
        commissionRate: input.commissionRate != null ? String(input.commissionRate) : broker.commissionRate,
        updatedAt: new Date(),
      }).where(and(eq(brokers.id, input.brokerId), eq(brokers.isActive, false))).returning();
      if (!updated) {
        throw new TRPCError({ code: "CONFLICT", message: `Broker ${input.brokerId} is no longer pending (concurrent approval)` });
      }

      await emitAuditLog(db, "BROKER_APPROVED", "broker", input.brokerId, ctx.user?.id, {
        approverKeycloakSub: approverSub,
        licenseNumber: broker.licenseNumber,
        naicomRegNumber: broker.naicomRegNumber ?? null,
        naicomVerification: "pending_manual_review", // no live NAICOM integration exists
        reviewNotes: input.reviewNotes ?? null,
      });
      return { broker: updated, approved: true as const };
    }),

  /** BR-2: Get broker portfolio (all policies managed) */
  getBrokerPortfolio: protectedProcedure
    .input(z.object({
      brokerId: z.number(),
      status: z.string().optional(),
      limit: z.number().default(50),
      offset: z.number().default(0),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { policies: [], total: 0 };

      // L-wave (L-P-3, 2026-09-19): IDOR fix — a broker portfolio is readable
      // only by the OWNING broker (session-derived brokers.userId) or staff.
      const [broker] = await db.select({ userId: brokers.userId }).from(brokers)
        .where(eq(brokers.id, input.brokerId)).limit(1);
      if (!broker) throw new TRPCError({ code: "NOT_FOUND", message: "Broker not found" });
      if (!isStaff(ctx) && broker.userId !== ctx.user?.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You can only read your own broker portfolio" });
      }

      const conditions = [eq(policies.brokerId, input.brokerId)];
      if (input.status) conditions.push(eq(policies.status, input.status as any));

      const [rows, [{ total }]] = await Promise.all([
        db.select().from(policies).where(and(...conditions))
          .orderBy(desc(policies.createdAt)).limit(input.limit).offset(input.offset),
        db.select({ total: count() }).from(policies).where(and(...conditions)),
      ]);

      return { policies: rows, total: Number(total) };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // UNDERWRITER WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** UW-1: Assess risk and make underwriting decision */
  assessRisk: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      // 2026-10-02 (A3): caller-supplied `riskScore` / `riskCategory` REMOVED —
      // a client could self-certify a low risk score (trust-boundary
      // violation). The score is now computed server-side from real DB inputs
      // by server/lib/riskScoring.ts and the category derives from its band.
      decision: z.enum(["approved", "approved_with_conditions", "referred", "declined", "counter_offered"]),
      premiumLoading: z.number().optional(),
      exclusions: z.array(z.string()).optional(),
      conditions: z.array(z.string()).optional(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // L-wave (L-S-2/L-P-2, 2026-09-19): underwriting decisions are
      // staff-only. Platform admins/supervisors pass directly; any other
      // caller must hold an ACTIVE stakeholder_profiles underwriter record
      // (fail-closed). Professional roles beyond admin/supervisor need the
      // Keycloak role-mapping work (L-S-5) — disclosed above.
      if (ctx.user?.id == null) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
      }
      if (!isStaff(ctx)) {
        const uw = await getActiveStakeholderProfile(db, ctx.user.id, ["underwriter"]);
        if (!uw) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Underwriting decisions require admin/supervisor or an active underwriter stakeholder profile",
          });
        }
      }

      // Load + tenant-scope the policy BEFORE any decision is recorded.
      const [policy] = await db.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      assertTenantOwnership(policy.tenantId, ctx.user?.tenantId ?? 0, "Policy");

      // L-wave: valid state transitions only — a decision is recorded from
      // draft/quoted (pending underwriting); every other state is refused
      // and the terminal flip below carries the guard atomically.
      const ASSESSABLE_FROM = ["draft", "quoted"] as const;
      if (!(ASSESSABLE_FROM as readonly string[]).includes(policy.status ?? "")) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Policy ${input.policyId} cannot be assessed from status '${policy.status}' (only draft/quoted)`,
        });
      }

      // 2026-10-02 (A3): compute the risk score SERVER-SIDE from the policy's
      // own row + the policyholder's real claims history. Fail-closed: if the
      // DB lookups fail this throws and NO assessment is persisted — we never
      // fall back to a default (or caller-supplied) score.
      const risk = await computeUnderwritingRiskScore(db, {
        customerId: policy.customerId,
        coverageType: policy.coverageType ?? null,
        sumInsured: policy.sumInsured != null ? Number(policy.sumInsured) : null,
      });

      const [assessment] = await db.insert(underwritingAssessments).values({
        policyId: input.policyId,
        underwriterId: ctx.user?.id ?? undefined,
        decision: input.decision,
        riskScore: String(risk.score),
        riskCategory: risk.band,
        premiumLoading: input.premiumLoading ? String(input.premiumLoading) : null,
        exclusions: input.exclusions ?? [],
        conditions: input.conditions ?? [],
        notes: input.notes ?? null,
        decisionDate: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      // Update policy status based on decision — ATOMIC from-state guard so a
      // concurrent bind/cancel cannot be clobbered, and referred /
      // counter_offered leave the policy in its current state.
      if (input.decision === "approved" || input.decision === "approved_with_conditions") {
        const flipped = await db.update(policies).set({ status: "bound", updatedAt: new Date() })
          .where(and(eq(policies.id, input.policyId), inArray(policies.status, [...ASSESSABLE_FROM])))
          .returning({ id: policies.id });
        if (flipped.length === 0) {
          throw new TRPCError({ code: "CONFLICT", message: `Policy ${input.policyId} is no longer assessable (concurrent status change)` });
        }
      } else if (input.decision === "declined") {
        const flipped = await db.update(policies).set({ status: "cancelled", updatedAt: new Date() })
          .where(and(eq(policies.id, input.policyId), inArray(policies.status, [...ASSESSABLE_FROM])))
          .returning({ id: policies.id });
        if (flipped.length === 0) {
          throw new TRPCError({ code: "CONFLICT", message: `Policy ${input.policyId} is no longer assessable (concurrent status change)` });
        }
      }

      await emitFluvioEvent(db, "underwriting-events", {
        eventType: "underwriting.decision_made",
        policyId: input.policyId,
        decision: input.decision,
        riskScore: risk.score,
      });

      await emitAuditLog(db, "UNDERWRITING_DECISION", "underwriting_assessment", assessment.id, ctx.user?.id, {
        policyId: input.policyId, decision: input.decision,
        approverUserId: ctx.user?.id ?? null,
        approverRole: callerRole(ctx) ?? null,
        riskScore: risk.score,
        riskBand: risk.band,
      });

      return {
        assessment,
        riskScore: risk.score,
        riskBand: risk.band,
        riskFactors: risk.factors,
      };
    }),

  /** UW-2: Get pending underwriting queue */
  getUnderwritingQueue: protectedProcedure
    .input(z.object({
      limit: z.number().default(20),
      offset: z.number().default(0),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { items: [], total: 0 };

      // L-wave (L-P-2, 2026-09-19): the underwriting queue is staff-only —
      // it enumerates every draft policy platform-wide (targeting surface).
      requireStaff(ctx, "getUnderwritingQueue");

      const [items, [{ total }]] = await Promise.all([
        db.select().from(policies)
          .where(eq(policies.status, "draft"))
          .orderBy(asc(policies.createdAt))
          .limit(input.limit).offset(input.offset),
        db.select({ total: count() }).from(policies).where(eq(policies.status, "draft")),
      ]);

      return { items, total: Number(total) };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // CLAIMS ADJUSTER WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** CA-1: Assign claim to adjuster */
  assignClaim: protectedProcedure
    .input(z.object({
      claimId: z.number().int().positive(),
      adjusterId: z.number().int().positive(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // L-wave (L-S-1, 2026-09-19): claim assignment is staff-only
      // (admin/supervisor — claims-manager mapping is pending L-S-5).
      requireStaff(ctx, "assignClaim");

      // F11-2: read the claim so the workflow event records the REAL prior
      // status instead of a fabricated "submitted".
      const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      // Tenant isolation: same ownership rule as getClaimById.
      assertTenantOwnership(claim.tenantId, ctx.user?.tenantId ?? 0, "Claim");
      const fromStatus = claim.status;

      // L-wave (L-S-1): adjusterId must reference a VALID adjuster — an
      // active stakeholder_profiles row with claims_adjuster capability and
      // claim authority covering the claimed amount (fail-closed when no
      // authority is recorded). adjusterId is the adjuster's userId, matching
      // claims.assignedAdjusterId semantics.
      const adjuster = await getActiveStakeholderProfile(db, input.adjusterId, ["claims_adjuster"]);
      if (!adjuster) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `adjusterId ${input.adjusterId} is not an active claims_adjuster stakeholder`,
        });
      }
      const authority = adjuster.maxClaimAuthority == null ? NaN : Number(adjuster.maxClaimAuthority);
      if (!Number.isFinite(authority) || authority < Number(claim.claimedAmount ?? 0)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Adjuster ${input.adjusterId} has no claim authority covering the claimed amount ${claim.claimedAmount} (fail-closed)`,
        });
      }

      // INS-7: FROM-state guard applied atomically — assignment can never
      // regress a decided/terminal claim (approved/paid/closed/...) back to
      // under_review, and two concurrent assignments cannot both win.
      const assigned = await db.update(claims).set({
        assignedAdjusterId: input.adjusterId,
        status: "under_review",
        updatedAt: new Date(),
      }).where(and(
        eq(claims.id, input.claimId),
        inArray(claims.status, [...ASSIGNABLE_FROM_STATUSES]),
      )).returning({ id: claims.id });
      if (assigned.length === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Claim ${input.claimId} cannot be assigned from status '${fromStatus}'`,
        });
      }

      await db.insert(claimWorkflowEvents).values({
        claimId: input.claimId,
        eventType: "claim.assigned",
        fromStatus,
        toStatus: "under_review",
        triggeredBy: ctx.user?.id ?? undefined,
        payload: { adjusterId: input.adjusterId },
      });

      // L-wave (L-S-1): audit every assignment with assigner identity.
      await emitAuditLog(db, "CLAIM_ASSIGNED", "claim", input.claimId, ctx.user?.id, {
        adjusterId: input.adjusterId,
        adjusterStakeholderId: adjuster.id,
        fromStatus,
      });

      return { success: true };
    }),

  /** CA-2: Adjudicate claim (approve/reject/partial) */
  adjudicateClaim: financialProcedure
    .input(z.object({
      claimId: z.number().int().positive(),
      decision: z.enum(["approved", "partially_approved", "rejected"]),
      // Positive when present; REQUIRED (and > 0) for approvals — enforced in
      // the handler because rejected decisions must not carry an amount.
      approvedAmount: z.number().positive().optional(),
      rejectionReason: z.string().optional(),
      investigationNotes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const statusMap = {
        approved: "approved",
        partially_approved: "partially_approved",
        rejected: "rejected",
      } as const;

      // Money integrity: an approval without a positive approvedAmount would
      // be unsettleable — settleClaimPayment pays the recorded approvedAmount,
      // never a caller-supplied figure.
      if (
        input.decision !== "rejected" &&
        (input.approvedAmount === undefined ||
          !Number.isFinite(input.approvedAmount) ||
          input.approvedAmount <= 0)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "approvedAmount must be a positive number for approved/partially_approved decisions",
        });
      }

      const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

      // 2026-12-01 (W5-B item 6): EXCLUSIONS enforcement. An approval
      // matching an active exclusion (claim_exclusions table — product or
      // platform-wide — or the policy's underwriting-assessment exclusions)
      // is refused; rejections are always allowed. Fail-closed: a rules
      // load failure blocks the approval (never approve with the exclusion
      // state unknown). See server/lib/claimExclusions.ts.
      if (input.decision !== "rejected") {
        const [claimPolicy] = await db.select({ productId: policies.productId })
          .from(policies).where(eq(policies.id, claim.policyId)).limit(1);
        const exclusion = await checkClaimExclusions(db, {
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

      // L-wave (L-S-3, 2026-09-19): segregation of duties — the adjudicator
      // must be a DIFFERENT principal than the claimant and than the user who
      // FILED the claim. Identities are compared on keycloakSub; an
      // unverifiable caller identity fails closed (repo convention, AB-8).
      const adjudicatorSub = callerKeycloakSub(ctx, "adjudicateClaim");
      if (ctx.user?.id != null && claim.claimantId === ctx.user.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Segregation of duties: the claimant cannot adjudicate their own claim",
        });
      }
      const [filingEvent] = await db
        .select({ triggeredBy: claimWorkflowEvents.triggeredBy })
        .from(claimWorkflowEvents)
        .where(and(eq(claimWorkflowEvents.claimId, input.claimId), eq(claimWorkflowEvents.eventType, "claim.submitted")))
        .orderBy(asc(claimWorkflowEvents.id))
        .limit(1);
      if (filingEvent?.triggeredBy != null) {
        if (filingEvent.triggeredBy === ctx.user?.id) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Segregation of duties: the claim filer cannot adjudicate the same claim",
          });
        }
        // Defense in depth: distinct DB ids but the SAME Keycloak principal
        // is still self-dealing.
        const [filer] = await db.select({ keycloakSub: users.keycloakSub })
          .from(users).where(eq(users.id, filingEvent.triggeredBy)).limit(1);
        if (filer && filer.keycloakSub === adjudicatorSub) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Segregation of duties: the claim filer cannot adjudicate the same claim (Keycloak identity match)",
          });
        }
      }

      // INS-3: adjudication caps — an approval can never exceed what was
      // claimed, nor the policy's sum insured.
      if (input.decision !== "rejected") {
        const claimedAmount = Number(claim.claimedAmount);
        if (input.approvedAmount! > claimedAmount) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `approvedAmount ${input.approvedAmount} exceeds claimedAmount ${claimedAmount}`,
          });
        }
        const [policy] = await db.select({ sumInsured: policies.sumInsured })
          .from(policies).where(eq(policies.id, claim.policyId)).limit(1);
        const sumInsured = Number(policy?.sumInsured ?? NaN);
        if (Number.isFinite(sumInsured) && input.approvedAmount! > sumInsured) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `approvedAmount ${input.approvedAmount} exceeds policy sum insured ${sumInsured}`,
          });
        }
      }

      // 2026-11-30 (W3-A, bizrules-audit item 2): resolve the policy's
      // deductible AT adjudication and persist it on the claim (the
      // claims.deductible column existed but was never written).
      // Documented resolution: the MAXIMUM single coverage deductible
      // across the policy's coverage_items (deductibles do not stack per
      // claim; a policy with no coverage rows has deductible ₦0 — the
      // honest default, since no coverage can carry one).
      let resolvedDeductibleKobo = 0;
      if (input.decision !== "rejected") {
        const covRows = await db
          .select({ deductible: coverageItems.deductible })
          .from(coverageItems)
          .where(eq(coverageItems.policyId, claim.policyId));
        for (const c of covRows) {
          const d = nairaToKobo(c.deductible ?? "0");
          if (d > resolvedDeductibleKobo) resolvedDeductibleKobo = d;
        }
      }

      // 2026-11-30 (W3-A): reserve basis for the opening RBNS row below.
      const payoutKoboReserve =
        input.decision === "rejected"
          ? 0
          : Math.max(0, nairaToKobo(String(input.approvedAmount ?? 0)) - resolvedDeductibleKobo);

      // 2026-12-03 W21: atomic adjudication — state write + outbox + audit in
      // ONE drizzle transaction. Previously the event emission was best-effort
      // AFTER the DB commit.
      await db.transaction(async (tx) => {
        // F11-1: expected-state guard, applied ATOMICALLY in the UPDATE so a
        // concurrent adjudication cannot both win.
        const updated = await tx.update(claims).set({
          status: statusMap[input.decision],
          approvedAmount: input.decision === "rejected" ? null : String(input.approvedAmount),
          deductible: input.decision === "rejected" ? null : koboToNaira(resolvedDeductibleKobo),
          rejectionReason: input.rejectionReason ?? null,
          investigationNotes: input.investigationNotes ?? null,
          updatedAt: new Date(),
        }).where(
          and(
            eq(claims.id, input.claimId),
            inArray(claims.status, [...ADJUDICATABLE_FROM_STATUSES])
          )
        ).returning({ id: claims.id });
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
          triggeredBy: ctx.user?.id ?? undefined,
          payload: { approvedAmount: input.approvedAmount, rejectionReason: input.rejectionReason },
        });

        // 2026-12-03 W21: outbox insert (throwing) inside tx.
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

        // 2026-11-30 (W3-A, item 1): opening RBNS case reserve on a decided
        // claim — append-only claim_reserves (latest row = current reserve).
        if (input.decision !== "rejected") {
          await tx.insert(claimReserves).values({
            claimId: input.claimId,
            reserveAmount: koboToNaira(payoutKoboReserve),
            reserveType: "rbns",
            reason: "adjudication_opening_reserve",
            setBy: ctx.user?.id ?? null,
          } as never);
        }

        // L-wave (L-S-3, 2026-09-19): audit every adjudication with the
        // adjudicator's verifiable identity. 2026-12-03 W21: now throws inside
        // tx — a failed audit insert rolls back the adjudication.
        await tx.insert(auditLog).values({
          action: "CLAIM_ADJUDICATED",
          resource: "claim",
          resourceId: String(input.claimId),
          agentId: ctx.user?.id ?? null,
          metadata: {
            decision: input.decision,
            approvedAmount: input.approvedAmount ?? null,
            adjudicatorKeycloakSub: adjudicatorSub,
            userId: ctx.user?.id ?? null,
          },
          createdAt: new Date(),
        });
      });

      return { success: true };
    }),

  /** CA-2b: Appeal a rejected claim (INS-5) — rejected→appealed, SLA, re-adjudication queue */
  appealClaim: protectedProcedure
    .input(z.object({
      claimId: z.number().int().positive(),
      reason: z.string().min(10),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });

      // Only the claimant (or an admin) may appeal, and only a REJECTED claim
      // can enter the appeal path — the state guard is applied atomically.
      const isClaimant = ctx.user?.id != null && claim.claimantId === ctx.user.id;
      const isAdmin = (ctx.user as { role?: string } | undefined)?.role === "admin";
      if (!isClaimant && !isAdmin) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the claimant or an admin can appeal this claim" });
      }

      const slaDeadline = new Date(Date.now() + APPEAL_SLA_DAYS * 86_400_000);

      // 2026-12-03 W21: atomic appeal — claim flip + appeal row + workflow
      // event + outbox + audit in ONE drizzle transaction.
      const appeal = await db.transaction(async (tx) => {
        const flipped = await tx.update(claims).set({
          status: "appealed",
          updatedAt: new Date(),
        }).where(and(eq(claims.id, input.claimId), eq(claims.status, "rejected")))
          .returning({ id: claims.id });
        if (flipped.length === 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Claim ${input.claimId} cannot be appealed from status '${claim.status}' (only 'rejected')`,
          });
        }

        // One open appeal per claim (claim_appeals.claimId is UNIQUE).
        const [appealRow] = await tx.insert(claimAppeals).values({
          claimId: input.claimId,
          appellantId: ctx.user?.id ?? claim.claimantId,
          reason: input.reason,
          status: "open",
          slaDeadline,
        }).onConflictDoNothing({ target: claimAppeals.claimId }).returning();

        await tx.insert(claimWorkflowEvents).values({
          claimId: input.claimId,
          eventType: "claim.appealed",
          fromStatus: "rejected",
          toStatus: "appealed",
          triggeredBy: ctx.user?.id ?? undefined,
          payload: { reason: input.reason, slaDeadline: slaDeadline.toISOString(), queue: "appeals" },
        });

        // 2026-12-03 W21: outbox insert (throwing) inside tx.
        await enqueueOutboxEvent(tx, {
          aggregateId: String(input.claimId),
          aggregateType: "claim",
          eventType: "claim.appealed",
          topic: "claims-events",
          payload: {
            eventType: "claim.appealed",
            claimId: input.claimId,
            slaDeadline: slaDeadline.toISOString(),
          },
        });

        // 2026-12-03 W21: audit log throws inside tx.
        await tx.insert(auditLog).values({
          action: "CLAIM_APPEALED",
          resource: "claim",
          resourceId: String(input.claimId),
          agentId: ctx.user?.id ?? null,
          metadata: { reason: input.reason, userId: ctx.user?.id ?? null },
          createdAt: new Date(),
        });

        return appealRow ?? null;
      });

      return { success: true, appeal, slaDeadline, queue: "appeals" };
    }),

  /**
   * CA-3: Process claim settlement payment via TigerBeetle.
   *
   * 2026-12-01 (W5-B items 1+3): this mutation is now a THIN WRAPPER over
   * the single hardened settlement core (server/lib/claimSettlement.ts),
   * shared with the journey/parametric activity. The core adds the W5-B
   * pre-settlement FRAUD GATE (server/lib/claimFraudGate.ts — real
   * heuristic-v1 scoring via fraud_assessments, fail-closed on any scoring
   * outage, over-threshold/flagged claims held to 'investigation'). The
   * previous in-router implementation (which had ZERO fraud screening) is
   * preserved verbatim inside the core; no control was dropped.
   */
  settleClaimPayment: financialProcedure
    .input(z.object({
      claimId: z.number().int().positive(),
      paymentMethod: z.string().min(1),
      paymentRef: z.string().max(128).optional(),
      beneficiaryName: z.string().optional(),
      beneficiaryAccount: z.string().optional(),
      beneficiaryBank: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Fail-closed identity: SoD requires a verifiable staff principal.
      if (ctx.user?.id == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "settleClaimPayment: caller identity is not verifiable — refusing (fail-closed SoD)" });
      }
      const settlerSub = callerKeycloakSub(ctx, "settleClaimPayment");

      const result = await settleClaimPaymentCore(db, {
        claimId: input.claimId,
        paymentMethod: input.paymentMethod,
        paymentRef: input.paymentRef,
        beneficiaryName: input.beneficiaryName,
        beneficiaryAccount: input.beneficiaryAccount,
        beneficiaryBank: input.beneficiaryBank,
        actor: { kind: "staff", userId: ctx.user.id, keycloakSub: settlerSub },
        source: "insuranceWorkflows.settleClaimPayment",
      });
      return {
        idempotent: result.replayed,
        payment: result.payment,
        tigerBeetleRef: result.tbTransferId,
        tbSyncStatus: result.tbSyncStatus,
      };
    }),


  /** CA-4: Policy lifecycle sweeper (INS-1) — cron/Temporal-scheduled lapse/expiry transitions */
  sweepPolicyLifecycle: protectedProcedure
    .input(z.object({ dryRun: z.boolean().optional() }).optional())
    .mutation(async ({ ctx }) => {
      if ((ctx.user as { role?: string } | undefined)?.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can run the policy lifecycle sweeper" });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const result = await sweepPolicyLifecycle(db);
      await emitAuditLog(db, "POLICY_LIFECYCLE_SWEEP", "policy", 0, ctx.user?.id, result);
      await emitFluvioEvent(db, "policy-events", { eventType: "policy.lifecycle_sweep", ...result });
      return result;
    }),

  /**
   * 2026-12-01 (W5-B item 4): claims SLA engine — admin surface.
   * claimSlaOverview: active per-LoB targets + open breach counts.
   * claimSlaBreaches: paginated breach ledger (staff dashboard).
   * runClaimSlaSweep: run the breach/escalation sweep on demand (the same
   * engine the cron entry point server/cron/claimSlaSweep.ts runs).
   */
  claimSlaOverview: protectedProcedure.query(async ({ ctx }) => {
    if ((ctx.user as { role?: string } | undefined)?.role !== "admin") {
      throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can view the claims SLA overview" });
    }
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    const targets = await loadClaimSlaTargets(db); // fail-loud when unseeded
    const counts = await db.execute(sql`
      SELECT sla_type AS "slaType", COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE resolved_at IS NULL)::int AS open,
             COUNT(*) FILTER (WHERE escalated)::int AS escalated
      FROM claim_sla_breaches
      GROUP BY sla_type
    `);
    const escalatedClaims = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM claims WHERE status = 'escalated'
    `);
    return {
      targets,
      breaches: counts.rows,
      escalatedClaims: Number((escalatedClaims.rows[0] as { n: number } | undefined)?.n ?? 0),
    };
  }),

  claimSlaBreaches: protectedProcedure
    .input(z.object({
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0),
      slaType: z.enum(["ack", "first_response", "settlement"]).optional(),
      openOnly: z.boolean().default(true),
    }).optional())
    .query(async ({ input, ctx }) => {
      if ((ctx.user as { role?: string } | undefined)?.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can view claims SLA breaches" });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;
      const rows = await db.execute(sql`
        SELECT b.id, b.claim_id AS "claimId", b.sla_type AS "slaType",
               b.deadline_at AS "deadlineAt", b.breached_at AS "breachedAt",
               b.escalated, b.resolved_at AS "resolvedAt", b.metadata,
               c."claimNumber", c.status AS "claimStatus", c."claimType"
        FROM claim_sla_breaches b
        JOIN claims c ON c.id = b.claim_id
        WHERE (${input?.slaType ?? null}::text IS NULL OR b.sla_type = ${input?.slaType ?? null})
          AND (${input?.openOnly ?? true} = false OR b.resolved_at IS NULL)
        ORDER BY b.breached_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `);
      return { items: rows.rows, limit, offset };
    }),

  runClaimSlaSweep: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(5000).optional() }).optional())
    .mutation(async ({ input, ctx }) => {
      if ((ctx.user as { role?: string } | undefined)?.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can run the claims SLA sweep" });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const result = await sweepClaimSlaBreaches(db, { limit: input?.limit });
      await emitAuditLog(db, "CLAIM_SLA_SWEEP", "claim", 0, ctx.user?.id, { ...result });
      await emitFluvioEvent(db, "claims-events", { eventType: "claims.sla_sweep", ...result });
      return result;
    }),

  /** PH-7: Reinstate a lapsed policy (INS-9) — arrears, max lapse window, waiting-period reset */
  reinstatePolicy: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      amount: z.number().positive(),
      paymentMethod: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      const isOwner = ctx.user?.id != null && policy.customerId === ctx.user.id;
      const isAdmin = (ctx.user as { role?: string } | undefined)?.role === "admin";
      if (!isOwner && !isAdmin) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the policyholder or an admin can reinstate this policy" });
      }

      const lifecycle = await getOrInitLifecycle(db, input.policyId);
      const error = validateReinstatement(policy, lifecycle, input.amount);
      if (error) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error });

      const paymentRef = `PAY-REINSTATE-${input.policyId}`;
      // 2026-11-30 (W3-B, bizrules-audit — reinstatePolicy ordering): the TB
      // leg posts FIRST and is committed; the PG transaction below now runs
      // inside withTbCompensation (the settleClaimPayment PAY-1 pattern) so
      // a PG failure after TB commit posts a compensating reversal instead
      // of orphaning the credit. Also: amount via exact kobo (was float
      // *100), and the dead `tbResult ? "completed" : "pending"` branch is
      // removed — tbCreateTransfer never returns null (it throws), so the
      // pending branch was a stale fail-open assumption.
      const tbReq = {
        debitAccountId: `customer-${policy.customerId}`,
        creditAccountId: "insurer-premium-pool",
        amount: nairaToKobo(input.amount),
        ref: paymentRef,
        txType: "premium_payment",
      };
      const tbResult = await tbCreateTransfer({ ...tbReq });

      const now = new Date();
      await withTbCompensation("insuranceWorkflows.reinstatePolicy", tbReq, () => db.transaction(async (tx) => {
        await tx.insert(premiumPayments).values({
          policyId: input.policyId,
          paymentReference: paymentRef,
          amount: String(input.amount),
          currency: "NGN",
          paymentDate: now,
          paymentMethod: input.paymentMethod,
          channel: "web",
          status: "completed", // tbCreateTransfer threw otherwise — never pending
          tigerBeetleRef: tbResult?.id ?? null,
          createdAt: now,
          updatedAt: now,
        });
        // Atomic state guard: lapsed → active only.
        const reinstated = await tx.update(policies)
          .set({ status: "active", updatedAt: now })
          .where(and(eq(policies.id, input.policyId), eq(policies.status, "lapsed")))
          .returning({ id: policies.id });
        if (reinstated.length === 0) {
          throw new TRPCError({ code: "CONFLICT", message: `Policy ${input.policyId} is no longer lapsed (concurrent status change)` });
        }
        // INS-9: arrears cleared; waiting period RESTARTS from reinstatement
        // (fresh evidence-of-insurability semantics).
        await tx.update(policyLifecycleStates).set({
          arrearsAmount: "0",
          lapsedAt: null,
          reinstatedAt: now,
          waitingPeriodResetAt: now,
          updatedAt: now,
        }).where(eq(policyLifecycleStates.policyId, input.policyId));
        // 2026-12-03 W21: workflow event + outbox + audit inside tx.
        await tx.insert(policyWorkflowEvents).values({
          policyId: input.policyId,
          eventType: "policy.reinstated",
          fromStatus: "lapsed",
          toStatus: "active",
          triggeredBy: ctx.user?.id ?? undefined,
          payload: { amount: input.amount, waitingPeriodResetAt: now.toISOString() },
        });
        await enqueueOutboxEvent(tx, {
          aggregateId: String(input.policyId),
          aggregateType: "policy",
          eventType: "policy.reinstated",
          topic: "policy-events",
          payload: { eventType: "policy.reinstated", policyId: input.policyId },
        });
        await tx.insert(auditLog).values({
          action: "POLICY_REINSTATED",
          resource: "policy",
          resourceId: String(input.policyId),
          agentId: ctx.user?.id ?? null,
          metadata: { amount: input.amount, userId: ctx.user?.id ?? null },
          createdAt: new Date(),
        });
      }));

      return { success: true, waitingPeriodResetAt: now, tigerBeetleRef: tbResult?.id ?? null };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // BENEFICIARY LIFECYCLE (INS-13)
  // ═══════════════════════════════════════════════════════════════════════════

  /** BEN-1: Add or update a beneficiary; percentage-sum<=100 enforced; minor needs guardian */
  upsertBeneficiary: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      name: z.string().min(1),
      relationship: z.string().min(1),
      percentage: z.number().positive().max(100),
      dateOfBirth: z.string().optional(),
      isMinor: z.boolean().optional(),
      guardianName: z.string().optional(),
      nationalId: z.string().optional(),
      beneficiaryId: z.number().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [policy] = await db.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      const isOwner = ctx.user?.id != null && policy.customerId === ctx.user.id;
      const isAdmin = (ctx.user as { role?: string } | undefined)?.role === "admin";
      if (!isOwner && !isAdmin) throw new TRPCError({ code: "FORBIDDEN", message: "Not authorized for this policy" });

      // Minor/guardian rule: a minor beneficiary MUST name a guardian.
      const dob = input.dateOfBirth ? new Date(input.dateOfBirth) : null;
      const isMinor = input.isMinor ?? (dob != null && Date.now() - dob.getTime() < 18 * 365.25 * 86_400_000);
      if (isMinor && !input.guardianName) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A minor beneficiary requires a guardianName" });
      }

      // Percentage-sum validation across the policy's beneficiaries
      // (excluding the row being replaced): the total may never exceed 100%.
      const existing = await db.select({ id: beneficiaries.id, percentage: beneficiaries.percentage })
        .from(beneficiaries).where(eq(beneficiaries.policyId, input.policyId));
      const otherTotal = existing
        .filter(b => b.id !== input.beneficiaryId)
        .reduce((acc, b) => acc + Number(b.percentage), 0);
      const newTotal = Math.round((otherTotal + input.percentage) * 100) / 100;
      if (newTotal > 100) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Beneficiary percentages would total ${newTotal}% (> 100%)` });
      }

      let row;
      if (input.beneficiaryId != null) {
        const updated = await db.update(beneficiaries).set({
          name: input.name,
          relationship: input.relationship,
          percentage: String(input.percentage),
          dateOfBirth: dob,
          isMinor,
          guardianName: input.guardianName ?? null,
          nationalId: input.nationalId ?? null,
          updatedAt: new Date(),
        }).where(and(eq(beneficiaries.id, input.beneficiaryId), eq(beneficiaries.policyId, input.policyId))).returning();
        if (updated.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Beneficiary not found for this policy" });
        row = updated[0];
      } else {
        [row] = await db.insert(beneficiaries).values({
          policyId: input.policyId,
          name: input.name,
          relationship: input.relationship,
          percentage: String(input.percentage),
          dateOfBirth: dob,
          isMinor,
          guardianName: input.guardianName ?? null,
          nationalId: input.nationalId ?? null,
        }).returning();
      }
      await emitAuditLog(db, "BENEFICIARY_UPSERTED", "policy", input.policyId, ctx.user?.id, { beneficiaryId: row.id });
      return { beneficiary: row };
    }),

  /** BEN-2: Remove a beneficiary */
  removeBeneficiary: protectedProcedure
    .input(z.object({ policyId: z.number(), beneficiaryId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [policy] = await db.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      const isOwner = ctx.user?.id != null && policy.customerId === ctx.user.id;
      const isAdmin = (ctx.user as { role?: string } | undefined)?.role === "admin";
      if (!isOwner && !isAdmin) throw new TRPCError({ code: "FORBIDDEN", message: "Not authorized for this policy" });
      const deleted = await db.delete(beneficiaries)
        .where(and(eq(beneficiaries.id, input.beneficiaryId), eq(beneficiaries.policyId, input.policyId)))
        .returning({ id: beneficiaries.id });
      if (deleted.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Beneficiary not found for this policy" });
      await emitAuditLog(db, "BENEFICIARY_REMOVED", "policy", input.policyId, ctx.user?.id, { beneficiaryId: input.beneficiaryId });
      return { success: true };
    }),

  /** BEN-3: List beneficiaries for a policy */
  listBeneficiaries: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [policy] = await db.select({ customerId: policies.customerId }).from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);
      if (!policy) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      const isOwner = ctx.user?.id != null && policy.customerId === ctx.user.id;
      const isAdmin = (ctx.user as { role?: string } | undefined)?.role === "admin";
      if (!isOwner && !isAdmin) throw new TRPCError({ code: "FORBIDDEN", message: "Not authorized for this policy" });
      const items = await db.select().from(beneficiaries).where(eq(beneficiaries.policyId, input.policyId));
      return { items };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // ACTUARY WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** AC-1: Compute actuarial reserves */
  computeReserves: protectedProcedure
    .input(z.object({
      reserveType: z.string(),
      productId: z.number().optional(),
      coverageType: z.string().optional(),
      reportingPeriod: z.string(),
      methodology: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Simplified reserve computation
      const activePolicies = await db.select({ total: sum(policies.sumInsured) })
        .from(policies).where(eq(policies.status, "active"));
      const totalSumInsured = Number(activePolicies[0]?.total ?? 0);

      const grossReserve = totalSumInsured * 0.05; // 5% reserve ratio
      const netReserve = grossReserve * 0.8;

      const [reserve] = await db.insert(actuarialReserves).values({
        reserveType: input.reserveType,
        productId: input.productId ?? null,
        calculationDate: new Date(),
        grossReserve: String(grossReserve),
        netReserve: String(netReserve),
        methodology: input.methodology ?? "chain_ladder",
        reportingPeriod: input.reportingPeriod,
        calculatedBy: ctx.user?.id ?? undefined,
        createdAt: new Date(),
      }).returning();

      await emitAuditLog(db, "RESERVES_COMPUTED", "actuarial_reserve", reserve.id, ctx.user?.id, {
        reserveType: input.reserveType, grossReserve, netReserve,
      });

      return { reserve, grossReserve, netReserve };
    }),

  /** AC-2: Generate IFRS17 measurement group */
  generateIfrs17Report: protectedProcedure
    .input(z.object({
      groupCode: z.string(),
      productId: z.number().optional(),
      measurementModel: z.enum(["GMM", "PAA", "VFA"]),
      reportingPeriod: z.string(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Simplified IFRS17 calculation
      const csm = 1000000; // Contractual Service Margin
      const ra = 50000;    // Risk Adjustment
      const lrc = csm + ra;

      const [group] = await db.insert(ifrs17MeasurementGroups).values({
        groupCode: input.groupCode,
        productId: input.productId ?? null,
        measurementModel: input.measurementModel,
        reportingPeriod: input.reportingPeriod,
        csm: String(csm),
        ra: String(ra),
        lrc: String(lrc),
        lrc_remaining: String(lrc * 0.9),
        calculatedAt: new Date(),
        calculatedBy: ctx.user?.id ?? undefined,
        createdAt: new Date(),
      }).returning();

      return { group, csm, ra, lrc };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // COMPLIANCE OFFICER WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** CO-1: Submit NAICOM regulatory report */
  submitNaicomReport: protectedProcedure
    .input(z.object({
      reportType: z.string(),
      reportingPeriod: z.string(),
      dueDate: z.string(),
      reportData: z.record(z.string(), z.unknown()),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [report] = await db.insert(naicomReports).values({
        reportType: input.reportType,
        reportingPeriod: input.reportingPeriod,
        submissionDate: new Date(),
        status: "submitted",
        reportData: input.reportData,
        submittedBy: ctx.user?.id ?? undefined,
        dueDate: new Date(input.dueDate),
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      await emitAuditLog(db, "NAICOM_REPORT_SUBMITTED", "naicom_report", report.id, ctx.user?.id, {
        reportType: input.reportType, reportingPeriod: input.reportingPeriod,
      });

      return { report };
    }),

  /** CO-2: List pending compliance filings */
  getPendingComplianceFilings: protectedProcedure
    .query(async () => {
      const db = await getDb();
      if (!db) return { reports: [] };

      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      const reports = await db.select().from(naicomReports)
        .where(eq(naicomReports.status, "pending"))
        .orderBy(asc(naicomReports.dueDate))
        .limit(500);

      return { reports };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // REINSURER WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** RI-1: Create reinsurance treaty */
  createTreaty: protectedProcedure
    .input(z.object({
      reinsurerName: z.string(),
      type: z.enum(["proportional", "non_proportional", "quota_share", "surplus", "excess_of_loss", "stop_loss", "catastrophe"]),
      retentionLimit: z.number().positive(),
      cessionLimit: z.number().positive(),
      // 2026-11-30 (W3-B, bizrules-audit — unsafe cession): unit convention
      // BOUNDED. The schema stores PERCENT (0–100, e.g. 40.0000 = 40%) per
      // the column comment on reinsuranceTreaties.cessionPercentage; the
      // input was unbounded, so 0.40 (fraction-thinking) silently ceded
      // 0.4% and 400 ceded 4× the gross. Now hard-validated 0 < p ≤ 100.
      cessionPercentage: z.number().gt(0).max(100),
      premiumRate: z.number().gt(0).max(1), // fraction (0.05 = 5%)
      startDate: z.string(),
      endDate: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const treatyNumber = `TRT-${Date.now()}`;
      const [treaty] = await db.insert(reinsuranceTreaties).values({
        treatyNumber,
        reinsurerName: input.reinsurerName,
        type: input.type,
        retentionLimit: String(input.retentionLimit),
        cessionLimit: String(input.cessionLimit),
        cessionPercentage: String(input.cessionPercentage),
        premiumRate: String(input.premiumRate),
        startDate: new Date(input.startDate),
        endDate: input.endDate ? new Date(input.endDate) : null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      await emitAuditLog(db, "TREATY_CREATED", "reinsurance_treaty", treaty.id, ctx.user?.id, { treatyNumber });
      return { treaty, treatyNumber };
    }),

  /** RI-2: Cede a policy to reinsurance treaty */
  cedePolicyToTreaty: financialProcedure
    .input(z.object({
      treatyId: z.number(),
      policyId: z.number(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [treaty] = await db.select().from(reinsuranceTreaties)
        .where(eq(reinsuranceTreaties.id, input.treatyId)).limit(1);
      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, input.policyId)).limit(1);

      if (!treaty || policy === undefined) throw new TRPCError({ code: "NOT_FOUND", message: "Treaty or policy not found" });
      // 2026-11-30 (W3-B): fail-closed on inactive treaties (was unchecked).
      if (!treaty.isActive) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Treaty ${input.treatyId} is inactive — cannot cede (fail-closed)` });
      }

      // 2026-11-30 (W3-B, bizrules-audit — unsafe TS cession): the float
      // multiply `premium * cessionPct` is REPLACED with exact integer-kobo
      // math (server/lib/moneyKobo.ts). Unit convention: the stored
      // cessionPercentage is PERCENT (0–100, 4dp). Exact conversion:
      // pct10k = percent × 10^4 (exact at numeric(7,4)); fraction =
      // pct10k / 1_000_000. The ceded leg FLOORS (insurer never over-cedes)
      // and retained = gross − ceded EXACTLY — ceded + retained === gross
      // penny-for-penny, by construction (documented allocation method:
      // floor-ceded / exact-complement-retained). The ceded SUM INSURED is
      // capped at the treaty's cessionLimit when one is filed.
      const pct10k = Math.round(Number(treaty.cessionPercentage ?? "0") * 10_000);
      if (pct10k <= 0 || pct10k > 1_000_000) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Treaty ${input.treatyId} cessionPercentage '${treaty.cessionPercentage}' outside the 0–100 percent convention (fail-closed)` });
      }
      const grossPremiumKobo = nairaToKobo(policy.annualPremium ?? "0");
      const grossSiKobo = nairaToKobo(policy.sumInsured ?? "0");
      const cessionLimitKobo = treaty.cessionLimit != null ? nairaToKobo(treaty.cessionLimit) : null;
      const cededPremiumKobo = proRataKobo(grossPremiumKobo, pct10k, 1_000_000);
      let cededSiKobo = proRataKobo(grossSiKobo, pct10k, 1_000_000);
      if (cessionLimitKobo != null && cededSiKobo > cessionLimitKobo) cededSiKobo = cessionLimitKobo;

      const [cession] = await db.insert(reinsuranceCessions).values({
        treatyId: input.treatyId,
        policyId: input.policyId,
        cededPremium: koboToNaira(cededPremiumKobo),
        cededSumInsured: koboToNaira(cededSiKobo),
        retainedPremium: koboToNaira(grossPremiumKobo - cededPremiumKobo),
        retainedSumInsured: koboToNaira(grossSiKobo - cededSiKobo),
        cessionDate: new Date(),
        status: "pending",
        createdAt: new Date(),
      }).returning();

      return { cession };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // ADMIN WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** AD-1: Create insurance product
   *  2026-10-02 (A2 — product creation governance):
   *  - ROLE GATE: elevated role required (admin or supervisor — the repo's
   *    established elevated pair, cf. server/lib/lifecycleWorkflows.ts);
   *    unknown/missing role → FORBIDDEN (fail-closed).
   *  - productCode format enforced (server/lib/niiraTaxonomy.ts).
   *  - coverageType zod enum mirrors the coverage_type pgEnum — unknown
   *    classes rejected by input parsing (fail-closed).
   *  - LIFECYCLE: products are created DRAFT (isActive=false). The schema's
   *    lifecycle signal is the isActive boolean; no approval procedure exists
   *    in this router, so activation is not fabricated here — creation is
   *    never active and no caller-supplied isActive is accepted.
   *  - Response exposes the NAICOM class for the coverage type.
   */
  createProduct: protectedProcedure
    .input(z.object({
      productCode: z.string().regex(PRODUCT_CODE_REGEX, "Invalid productCode format"),
      name: z.string(),
      description: z.string().optional(),
      coverageType: z.enum(["life", "health", "motor", "property", "liability", "marine", "aviation", "agriculture", "credit", "travel", "micro", "group_life", "annuity", "pension"]),
      minPremium: z.number(),
      maxCoverageAmount: z.number().optional(),
      minAge: z.number().optional(),
      maxAge: z.number().optional(),
      waitingPeriodDays: z.number().optional(),
      policyTermMonths: z.number().optional(),
      regulatoryApprovalRef: z.string().optional(),
      naicomProductCode: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      // A2: fail-closed role gate — only admin/supervisor may create products.
      const role = ctx.user?.role;
      if (role !== "admin" && role !== "supervisor") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Product creation requires an elevated role (admin or supervisor)",
        });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [product] = await db.insert(insuranceProducts).values({
        productCode: input.productCode,
        name: input.name,
        description: input.description ?? null,
        coverageType: input.coverageType,
        minPremium: String(input.minPremium),
        maxCoverageAmount: input.maxCoverageAmount ? String(input.maxCoverageAmount) : null,
        minAge: input.minAge ?? null,
        maxAge: input.maxAge ?? null,
        waitingPeriodDays: input.waitingPeriodDays ?? 0,
        policyTermMonths: input.policyTermMonths ?? 12,
        isActive: false, // A2: draft lifecycle — never active at creation
        regulatoryApprovalRef: input.regulatoryApprovalRef ?? null,
        naicomProductCode: input.naicomProductCode ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      await emitAuditLog(db, "PRODUCT_CREATED", "insurance_product", product.id, ctx.user?.id, {
        productCode: input.productCode, name: input.name,
      });

      return { product, naicomClass: naicomClassFor(input.coverageType) };
    }),

  /** AD-2: Get platform-wide insurance dashboard */
  getInsuranceDashboard: protectedProcedure
    .query(async () => {
      const db = await getDb();
      if (!db) return { stats: {} };

      const [
        totalPolicies,
        activePolicies,
        totalClaims,
        pendingClaims,
        totalPremiums,
        totalProducts,
      ] = await Promise.all([
        db.select({ count: count() }).from(policies),
        db.select({ count: count() }).from(policies).where(eq(policies.status, "active")),
        db.select({ count: count() }).from(claims),
        db.select({ count: count() }).from(claims).where(eq(claims.status, "submitted")),
        db.select({ total: sum(premiumPayments.amount) }).from(premiumPayments).where(eq(premiumPayments.status, "completed")),
        db.select({ count: count() }).from(insuranceProducts).where(eq(insuranceProducts.isActive, true)),
      ]);

      return {
        stats: {
          totalPolicies: Number(totalPolicies[0]?.count ?? 0),
          activePolicies: Number(activePolicies[0]?.count ?? 0),
          totalClaims: Number(totalClaims[0]?.count ?? 0),
          pendingClaims: Number(pendingClaims[0]?.count ?? 0),
          totalPremiumsCollected: Number(totalPremiums[0]?.total ?? 0),
          activeProducts: Number(totalProducts[0]?.count ?? 0),
        },
      };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // ENDORSEMENT WORKFLOWS
  // ═══════════════════════════════════════════════════════════════════════════

  /** EN-1: Request policy endorsement */
  requestEndorsement: protectedProcedure
    .input(z.object({
      policyId: z.number(),
      type: z.enum(["addition", "deletion", "modification", "extension", "reduction", "cancellation", "reinstatement"]),
      effectiveDate: z.string(),
      description: z.string(),
      premiumAdjustment: z.number().optional(),
      sumInsuredAdjustment: z.number().optional(),
      changesDetail: z.record(z.string(), z.unknown()).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const endorsementNumber = `END-${Date.now()}-${input.policyId}`;
      const [endorsement] = await db.insert(endorsements).values({
        endorsementNumber,
        policyId: input.policyId,
        type: input.type,
        effectiveDate: new Date(input.effectiveDate),
        description: input.description,
        premiumAdjustment: input.premiumAdjustment ? String(input.premiumAdjustment) : "0",
        sumInsuredAdjustment: input.sumInsuredAdjustment ? String(input.sumInsuredAdjustment) : "0",
        changesDetail: input.changesDetail ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      await emitFluvioEvent(db, "policy-events", {
        eventType: "policy.endorsement_requested",
        policyId: input.policyId,
        endorsementNumber,
        type: input.type,
      });

      return { endorsement, endorsementNumber };
    }),

  /** EN-2 (2026-11-30, W3-A, bizrules-audit item 8): EXECUTE an endorsement.
   *  Endorsements were RECORD-ONLY: the intake mutation above persisted the
   *  row (with a caller-supplied, backdatable effectiveDate) and nothing
   *  ever applied the premium/coverage delta to the policy. This mutation
   *  executes a requested endorsement ATOMICALLY:
   *    1. fail-closed NOT_FOUND (endorsement/policy) + CONFLICT if already
   *       executed (approvedAt set — idempotent, no double-apply);
   *    2. sign validation against type (addition/extension/reinstatement →
   *       premium/sum-insured delta must be >= 0; deletion/reduction/
   *       cancellation → <= 0) — a mismatch is a 400, not a silent coerce;
   *    3. policy annualPremium/sumInsured updated by the FULL recorded
   *       delta (the recorded adjustments are ANNUAL figures); the mid-term
   *       charge/refund posts PRO-RATA on remaining days (exact kobo);
   *    4. TB transfer for the pro-rata amount (fail-closed on outage) —
   *       positive delta: customer → insurer-premium-pool; negative: pool
   *       → customer;
   *    5. endorsement stamped approvedBy/approvedAt + effectiveDate=NOW
   *       (the caller-supplied date is NOT trusted for execution);
   *    6. audit event + workflow event, all inside ONE transaction.
   */
  approveEndorsement: financialProcedure
    .input(z.object({ endorsementId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [endorsement] = await db.select().from(endorsements)
        .where(eq(endorsements.id, input.endorsementId)).limit(1);
      if (!endorsement) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Endorsement ${input.endorsementId} not found` });
      }
      if (endorsement.approvedAt != null) {
        throw new TRPCError({ code: "CONFLICT", message: `Endorsement ${input.endorsementId} already executed at ${endorsement.approvedAt.toISOString()}` });
      }
      const [policy] = await db.select().from(policies)
        .where(eq(policies.id, endorsement.policyId)).limit(1);
      if (!policy) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Policy ${endorsement.policyId} for endorsement not found` });
      }

      const deltaKobo = nairaToKobo(endorsement.premiumAdjustment ?? "0");
      const siDeltaKobo = nairaToKobo(endorsement.sumInsuredAdjustment ?? "0");
      const positiveTypes = new Set(["addition", "extension", "reinstatement"]);
      const negativeTypes = new Set(["deletion", "reduction", "cancellation"]);
      if (positiveTypes.has(endorsement.type) && (deltaKobo < 0 || siDeltaKobo < 0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Endorsement type '${endorsement.type}' cannot carry a negative premium/sum-insured delta` });
      }
      if (negativeTypes.has(endorsement.type) && (deltaKobo > 0 || siDeltaKobo > 0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Endorsement type '${endorsement.type}' cannot carry a positive premium/sum-insured delta` });
      }

      // Pro-rata mid-term charge (annual delta × remaining / total days).
      // Dates missing/inverted with a non-zero delta → fail-closed.
      let proRataKoboDue = 0;
      if (deltaKobo !== 0) {
        if (policy.startDate == null || policy.endDate == null ||
            policy.endDate.getTime() <= policy.startDate.getTime()) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Policy ${policy.id} has missing/inverted dates — pro-rata endorsement charge cannot be computed (fail-closed)`,
          });
        }
        const now = new Date();
        const totalDays = wholeDaysBetween(policy.startDate, policy.endDate);
        const usedDays = Math.min(Math.max(wholeDaysBetween(policy.startDate, now), 0), totalDays);
        proRataKoboDue = proRataKobo(deltaKobo, totalDays - usedDays, totalDays);
      }

      // 2026-11-30 (W3-A fix cycle 1, verifier FLAG 2): the TB leg posts
      // FIRST and is then committed — the policy/endorsement/audit DB
      // transaction below runs inside withTbCompensation (the same pattern
      // as settleClaimPayment, PAY-1) so a post-TB DB failure posts a
      // compensating reversal (ENDORSEMENT-<n>-REV) and rethrows loudly
      // instead of orphaning the charge (money moved, no platform record).
      const tbReq = proRataKoboDue !== 0
        ? {
            debitAccountId: proRataKoboDue > 0 ? `customer-${policy.customerId}` : "insurer-premium-pool",
            creditAccountId: proRataKoboDue > 0 ? "insurer-premium-pool" : `customer-${policy.customerId}`,
            amount: Math.abs(proRataKoboDue),
            ref: `ENDORSEMENT-${endorsement.endorsementNumber}`,
            txType: "endorsement_premium",
          }
        : null;
      let tbRef: string | null = null;
      if (tbReq) {
        const tbResult = await tbCreateTransfer(tbReq);
        tbRef = tbResult?.id ?? null;
      }

      const now = new Date();
      const newPremiumKobo = nairaToKobo(policy.annualPremium ?? "0") + deltaKobo;
      const newSumInsuredKobo = nairaToKobo(policy.sumInsured ?? "0") + siDeltaKobo;
      if (newPremiumKobo < 0 || newSumInsuredKobo < 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Endorsement delta would drive premium/sum-insured negative (fail-closed)" });
      }

      const execEndorsementTx = () => db.transaction(async (tx) => {
        await tx.update(policies).set({
          annualPremium: koboToNaira(newPremiumKobo),
          sumInsured: koboToNaira(newSumInsuredKobo),
          status: policy.status === "active" ? "endorsed" : policy.status,
          updatedAt: now,
        }).where(eq(policies.id, policy.id));

        await tx.update(endorsements).set({
          approvedBy: ctx.user?.id ?? null,
          approvedAt: now,
          effectiveDate: now, // server-side — caller's backdatable date not trusted
          updatedAt: now,
        }).where(eq(endorsements.id, endorsement.id));

        await tx.insert(policyWorkflowEvents).values({
          policyId: policy.id,
          eventType: "policy.endorsement_executed",
          payload: {
            endorsementNumber: endorsement.endorsementNumber,
            type: endorsement.type,
            premiumDeltaApplied: koboToNaira(deltaKobo),
            sumInsuredDeltaApplied: koboToNaira(siDeltaKobo),
            proRataCharged: koboToNaira(proRataKoboDue),
            tbRef,
          },
        } as never);
      });
      // Compensation wrapper: DB failure after the TB leg → reversal posted.
      if (tbReq) {
        await withTbCompensation("insuranceWorkflows.approveEndorsement", tbReq, execEndorsementTx);
      } else {
        await execEndorsementTx();
      }

      await emitAuditLog(db, "ENDORSEMENT_EXECUTED", "endorsement", endorsement.id, ctx.user?.id, {
        endorsementNumber: endorsement.endorsementNumber,
        policyId: policy.id,
        type: endorsement.type,
        proRataCharged: koboToNaira(proRataKoboDue),
        tbRef,
      });
      await emitFluvioEvent(db, "policy-events", {
        eventType: "policy.endorsement_executed",
        policyId: policy.id,
        endorsementNumber: endorsement.endorsementNumber,
        type: endorsement.type,
      });

      return {
        success: true,
        endorsementNumber: endorsement.endorsementNumber,
        premiumDeltaApplied: koboToNaira(deltaKobo),
        sumInsuredDeltaApplied: koboToNaira(siDeltaKobo),
        proRataCharged: koboToNaira(proRataKoboDue),
        tbRef,
      };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // CLAIM RECOVERY & RESERVE WORKFLOWS (2026-11-30, W3-A, bizrules-audit 1/14)
  // Subrogation (third-party liable) + salvage recoveries after payout, and
  // RBNS case reserves. Tables: drizzle/0099_claim_recovery_reserves.sql.
  // ═══════════════════════════════════════════════════════════════════════════

  /** Record a subrogation/salvage recovery against a claim. Fail-closed:
   *  subrogation only exists AFTER the claim is paid (rights arise at
   *  payout); salvage requires at least an approved claim. */
  recordClaimRecovery: financialProcedure
    .input(z.object({
      claimId: z.number(),
      recoveryType: z.enum(["subrogation", "salvage"]),
      amount: z.string().regex(/^-?\d+(\.\d{1,2})?$/, "numeric(18,2) NGN string"),
      thirdParty: z.string().optional(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: `Claim ${input.claimId} not found` });
      if (input.recoveryType === "subrogation" && claim.status !== "paid") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Subrogation requires a PAID claim (status '${claim.status}') — recovery rights arise at payout`,
        });
      }
      if (input.recoveryType === "salvage" && !["approved", "partially_approved", "paid"].includes(claim.status)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Salvage requires an approved/paid claim (status '${claim.status}')`,
        });
      }
      const amountKobo = nairaToKobo(input.amount);
      if (amountKobo <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Recovery amount must be positive" });
      }
      const [recovery] = await db.insert(claimRecoveries).values({
        claimId: input.claimId,
        policyId: claim.policyId,
        recoveryType: input.recoveryType,
        amount: koboToNaira(amountKobo),
        status: "recorded",
        thirdParty: input.thirdParty ?? null,
        notes: input.notes ?? null,
        recordedBy: ctx.user?.id ?? null,
        updatedAt: new Date(),
      } as never).returning();
      await emitAuditLog(db, "CLAIM_RECOVERY_RECORDED", "claim_recovery", (recovery as { id: number }).id, ctx.user?.id, {
        claimId: input.claimId, recoveryType: input.recoveryType, amount: koboToNaira(amountKobo),
      });
      return { recovery };
    }),

  /** Advance a recovery through its lifecycle:
   *  recorded → pursuing → recovered | written_off. Invalid transitions
   *  (e.g. recovered → pursuing) are a CONFLICT, not a silent no-op. */
  updateClaimRecoveryStatus: financialProcedure
    .input(z.object({
      recoveryId: z.number(),
      status: z.enum(["pursuing", "recovered", "written_off"]),
      tbRef: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [rec] = await db.select().from(claimRecoveries).where(eq(claimRecoveries.id, input.recoveryId)).limit(1);
      if (!rec) throw new TRPCError({ code: "NOT_FOUND", message: `Recovery ${input.recoveryId} not found` });
      const allowed: Record<string, string[]> = {
        recorded: ["pursuing", "written_off"],
        pursuing: ["recovered", "written_off"],
        recovered: [],
        written_off: [],
      };
      if (!(allowed[rec.status] ?? []).includes(input.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Recovery ${input.recoveryId}: transition '${rec.status}' → '${input.status}' is not allowed`,
        });
      }
      // 2026-11-30 (W3-B, W3-A handoff ticket — recovery TB auto-posting):
      // marking a recovery 'recovered' now posts the REAL money movement —
      // funds arrive from the third-party/salvage suspense into the claims
      // reserve, replenishing the payout outflow. The status flip is
      // wrapped in withTbCompensation (a DB failure reverses the committed
      // receipt). Idempotent on re-play: the state machine above rejects a
      // second 'recovered' transition, and the deterministic ref
      // RECOVERY-<id> dedupes any retried post via the ref registry.
      // Fail-closed: a sidecar outage throws — no recovery is ever marked
      // recovered without its ledger receipt.
      let postedTbRef: string | null = null;
      if (input.status === "recovered") {
        const tbReq = {
          debitAccountId: "recovery-suspense",
          creditAccountId: "insurer-claims-reserve",
          amount: nairaToKobo(rec.amount),
          ref: `RECOVERY-${rec.id}`,
          txType: "claim_recovery_receipt",
        };
        const tbResult = await tbCreateTransfer({ ...tbReq });
        postedTbRef = tbResult?.id ?? null;
        const [updated] = await withTbCompensation(
          "insuranceWorkflows.updateClaimRecoveryStatus",
          tbReq,
          // 2026-11-30 (W4-A item 2): recovery_receipt GL intent enqueued
          // atomically with the status flip (RECOVERY-<id> ref dedupes).
          () => db.transaction(async (tx) => {
            const [row] = await tx.update(claimRecoveries).set({
              status: input.status,
              tbRef: postedTbRef ?? input.tbRef ?? rec.tbRef,
              updatedAt: new Date(),
            }).where(eq(claimRecoveries.id, input.recoveryId)).returning();
            await enqueueGlPosting(tx, {
              tbRef: `RECOVERY-${rec.id}`,
              transferClass: "recovery_receipt",
              amountKobo: tbReq.amount,
              memo: `claim ${rec.claimId} recovery receipt`,
            });
            return [row];
          })
        );
        await emitAuditLog(db, "CLAIM_RECOVERY_STATUS", "claim_recovery", input.recoveryId, ctx.user?.id, {
          from: rec.status, to: input.status, tbRef: postedTbRef ?? input.tbRef ?? null,
        });
        return { recovery: updated };
      }
      const [updated] = await db.update(claimRecoveries).set({
        status: input.status,
        tbRef: input.tbRef ?? rec.tbRef,
        updatedAt: new Date(),
      }).where(eq(claimRecoveries.id, input.recoveryId)).returning();
      await emitAuditLog(db, "CLAIM_RECOVERY_STATUS", "claim_recovery", input.recoveryId, ctx.user?.id, {
        from: rec.status, to: input.status, tbRef: input.tbRef ?? null,
      });
      return { recovery: updated };
    }),

  /** Set/adjust the RBNS case reserve (append-only — the latest row is the
   *  current reserve; history is never rewritten). */
  setClaimReserve: financialProcedure
    .input(z.object({
      claimId: z.number(),
      reserveAmount: z.string().regex(/^-?\d+(\.\d{1,2})?$/, "numeric(18,2) NGN string"),
      reserveType: z.enum(["rbns", "ibnr"]).optional(),
      reason: z.string().min(1, "reserve adjustments require a reason"),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: `Claim ${input.claimId} not found` });
      const amountKobo = nairaToKobo(input.reserveAmount);
      if (amountKobo < 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Reserve cannot be negative" });
      }
      const [row] = await db.insert(claimReserves).values({
        claimId: input.claimId,
        reserveAmount: koboToNaira(amountKobo),
        reserveType: input.reserveType ?? "rbns",
        reason: input.reason,
        setBy: ctx.user?.id ?? null,
      } as never).returning();
      return { reserve: row };
    }),

  /** Recovery + reserve summary for a claim (real rows only). */
  getClaimRecoverySummary: protectedProcedure
    .input(z.object({ claimId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const recs = await db.select().from(claimRecoveries)
        .where(eq(claimRecoveries.claimId, input.claimId));
      const reserves = await db.select().from(claimReserves)
        .where(eq(claimReserves.claimId, input.claimId))
        .orderBy(desc(claimReserves.createdAt));
      let subrogationKobo = 0, salvageKobo = 0, recoveredKobo = 0;
      for (const r of recs) {
        const a = nairaToKobo(r.amount);
        if (r.recoveryType === "subrogation") subrogationKobo += a;
        if (r.recoveryType === "salvage") salvageKobo += a;
        if (r.status === "recovered") recoveredKobo += a;
      }
      return {
        claimId: input.claimId,
        recoveries: recs,
        totals: {
          subrogationExpected: koboToNaira(subrogationKobo),
          salvageExpected: koboToNaira(salvageKobo),
          recoveredActual: koboToNaira(recoveredKobo),
        },
        currentReserve: reserves[0] ?? null,
        reserveHistory: reserves,
      };
    }),

  // ═══════════════════════════════════════════════════════════════════════════
  // QUERY ENDPOINTS (read-only)
  // ═══════════════════════════════════════════════════════════════════════════

  getPolicyById: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) return null;
      const [policy] = await db.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
      // Tenant isolation (F-05): a tenant user may not read another tenant's
      // policy. Platform users (no tenantId → 0 sentinel) are unscoped.
      if (policy) assertTenantOwnership(policy.tenantId, ctx.user?.tenantId ?? 0, "Policy");
      return policy ?? null;
    }),

  getClaimById: protectedProcedure
    .input(z.object({ claimId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) return null;
      const [claim] = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      // Tenant isolation (F-05): same ownership rule as getPolicyById.
      if (claim) assertTenantOwnership(claim.tenantId, ctx.user?.tenantId ?? 0, "Claim");
      return claim ?? null;
    }),

  listPolicies: protectedProcedure
    .input(z.object({
      customerId: z.number().optional(),
      agentId: z.number().optional(),
      status: z.string().optional(),
      limit: z.number().default(20),
      offset: z.number().default(0),
    }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) return { policies: [], total: 0 };

      const conditions: ReturnType<typeof eq>[] = [];
      // Tenant isolation (F-05): tenant users only list their own tenant's
      // policies.
      // M-wave (W2, 2026-09-19): previously users WITHOUT a tenantId
      // (tenantId=0 sentinel — the default for portal signups) were silently
      // UNSCOPED and read every tenant's policies. Fail-closed, matching the
      // L-eco disputeRefund.list gate: platform-scope reads require the
      // admin role; everyone else is scoped to their tenantId, and an
      // unresolvable tenantId denies the read.
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0 && ctx.user?.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Platform-scope policy reads require the admin role",
        });
      }
      if (tenantId !== 0) conditions.push(eq(policies.tenantId, tenantId));
      if (input.customerId) conditions.push(eq(policies.customerId, input.customerId));
      if (input.agentId) conditions.push(eq(policies.agentId, input.agentId));
      if (input.status) conditions.push(eq(policies.status, input.status as any));

      const [rows, [{ total }]] = await Promise.all([
        db.select().from(policies)
          .where(conditions.length ? and(...conditions) : undefined)
          .orderBy(desc(policies.createdAt)).limit(input.limit).offset(input.offset),
        db.select({ total: count() }).from(policies)
          .where(conditions.length ? and(...conditions) : undefined),
      ]);

      return { policies: rows, total: Number(total) };
    }),

  listClaims: protectedProcedure
    .input(z.object({
      policyId: z.number().optional(),
      status: z.string().optional(),
      adjusterId: z.number().optional(),
      limit: z.number().default(20),
      offset: z.number().default(0),
    }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) return { claims: [], total: 0 };

      const conditions: ReturnType<typeof eq>[] = [];
      // Tenant isolation (F-05): tenant users only list their own tenant's
      // claims.
      // M-wave (W2, 2026-09-19): platform-scope reads (tenantId=0 sentinel)
      // now require the admin role — same gate as listPolicies above and the
      // L-eco disputeRefund.list pattern. Fail-closed when tenantId is
      // unresolvable for non-admin callers.
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0 && ctx.user?.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Platform-scope claim reads require the admin role",
        });
      }
      if (tenantId !== 0) conditions.push(eq(claims.tenantId, tenantId));
      if (input.policyId) conditions.push(eq(claims.policyId, input.policyId));
      if (input.status) conditions.push(eq(claims.status, input.status as any));
      if (input.adjusterId) conditions.push(eq(claims.assignedAdjusterId, input.adjusterId));

      const [rows, [{ total }]] = await Promise.all([
        db.select().from(claims)
          .where(conditions.length ? and(...conditions) : undefined)
          .orderBy(desc(claims.createdAt)).limit(input.limit).offset(input.offset),
        db.select({ total: count() }).from(claims)
          .where(conditions.length ? and(...conditions) : undefined),
      ]);

      return { claims: rows, total: Number(total) };
    }),

  listProducts: protectedProcedure
    .input(z.object({
      coverageType: z.string().optional(),
      isActive: z.boolean().optional(),
      limit: z.number().default(20),
    }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { products: [] };

      const conditions: ReturnType<typeof eq>[] = [];
      if (input.coverageType) conditions.push(eq(insuranceProducts.coverageType, input.coverageType as any));
      if (input.isActive !== undefined) conditions.push(eq(insuranceProducts.isActive, input.isActive));

      const products = await db.select().from(insuranceProducts)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(asc(insuranceProducts.name)).limit(input.limit);

      return { products };
    }),

  getActuarialReserves: protectedProcedure
    .input(z.object({ reportingPeriod: z.string().optional() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { reserves: [] };

      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      const reserves = await db.select().from(actuarialReserves)
        .where(input.reportingPeriod ? eq(actuarialReserves.reportingPeriod, input.reportingPeriod) : undefined)
        .orderBy(desc(actuarialReserves.calculationDate))
        .limit(500);

      return { reserves };
    }),

  getReinsuranceTreaties: protectedProcedure
    .query(async () => {
      const db = await getDb();
      if (!db) return { treaties: [] };
      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      const treaties = await db.select().from(reinsuranceTreaties)
        .where(eq(reinsuranceTreaties.isActive, true))
        .orderBy(asc(reinsuranceTreaties.treatyNumber))
        .limit(500);
      return { treaties };
    }),

  getPolicyWorkflowHistory: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { events: [] };
      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      const events = await db.select().from(policyWorkflowEvents)
        .where(eq(policyWorkflowEvents.policyId, input.policyId))
        .orderBy(asc(policyWorkflowEvents.createdAt))
        .limit(500);
      return { events };
    }),

  getClaimWorkflowHistory: protectedProcedure
    .input(z.object({ claimId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return { events: [] };
      // 2026-09-19 (P-wave, perf #13): bounded result set (was unbounded).
      const events = await db.select().from(claimWorkflowEvents)
        .where(eq(claimWorkflowEvents.claimId, input.claimId))
        .orderBy(asc(claimWorkflowEvents.createdAt))
        .limit(500);
      return { events };
    }),
});
