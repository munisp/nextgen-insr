/**
 * memberCheckout router (2026-12-01, W8-A item 1) — member quote→bind
 * checkout glue. JUSTIFICATION FOR A NEW ROUTER (partition requires it): the
 * existing surfaces deliberately do NOT cover member self-serve bind —
 * `insuranceWorkflows.bindPolicy` is a financialProcedure (premium_collect is
 * held by admin/super_admin/agent/broker only, never role "user") and
 * `embeddedBind` is partner server-to-server. memberPayments pays DUE
 * premiums on EXISTING policies. This router is the member-scoped bind; the
 * payment itself reuses the REAL memberPayments.initiatePremiumPayment /
 * verifyPremiumPayment machinery unchanged (no payment logic is duplicated
 * here).
 *
 * W5-A BIND CONTRACT (sacred — implemented, never bypassed): this bind
 * applies the SAME gate sequence as insuranceWorkflows.bindPolicy with the
 * CANONICAL functions (runUnderwritingCheck imported from
 * journey-activities — the exact function the real bind path calls), in the
 * embeddedBind precedent's documented "same invariants" pattern:
 *   1. real persisted pending quote, owned by the caller, unexpired;
 *   2. premium/sumInsured from the QUOTE row only (never caller input);
 *   3. an approved underwriting_applications row satisfies the gate;
 *   4. else SI > ₦50m auto-bind authority cap → durable referred row +
 *      PRECONDITION_FAILED (quote stays pending — honest "under review");
 *   5. else the canonical runUnderwritingCheck runs inline (it persists
 *      its own durable decision row); not approved → PRECONDITION_FAILED;
 *   6. atomic guarded quote-claim (pending → converted) + policy insert in
 *      one transaction — concurrent/duplicate bind = QUOTE_CONSUMED;
 *   7. the policy binds as "bound" with a DUE premium ledger row — cover is
 *      NOT active until the REAL memberPayments premium is paid and
 *      verified. Payment failure → bound-but-unpaid policy + due premium,
 *      never a phantom active policy.
 */

import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { z } from "zod";

import {
  auditLog,
  customers,
  insuranceProducts,
  notifications,
  policies,
  policyWorkflowEvents,
  premiums,
} from "../../drizzle/schema";
import {
  policyQuotes,
  underwritingApplications,
} from "../../drizzle/schema.additions";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb, writeAuditLog } from "../db";
import { emitFluvioEvent, runUnderwritingCheck } from "../journey-activities";
import { logger } from "../_core/logger";
import { resolveAutoBindAuthority } from "../lib/underwritingAuthority";
import { checkPricingGovernance } from "../lib/pricingGovernance";
// 2026-12-04 (W33): pre-bind verification gate (fail-closed identity check).
import { assertPreBindVerification } from "../lib/preBindVerification";

type DrizzleDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

// W25 (2026-12-04): flat cap removed — tiered auto-bind authority via
// resolveAutoBindAuthority (agent/broker/junior ₦250k, senior ₦2m, CUO unlimited).

// Local copy of the member-router convention (memberRenewals.ts:63 et al.):
// resolve the customers row bound to this session user, if any.
async function resolveSessionCustomer(d: DrizzleDb, userId: number) {
  const [row] = await d
    .select()
    .from(customers)
    .where(eq(customers.keycloakSub, String(userId)))
    .limit(1);
  return row ?? null;
}

/** CSPRNG policy number — same construction as bindPolicy (L-wave AB-22a). */
function genPolicyNumber() {
  return `POL-${Date.now().toString(36).toUpperCase()}-${crypto
    .randomBytes(8)
    .toString("hex")
    .toUpperCase()}`;
}

// 2026-12-01 (W8-A): keyed on the quote ROW ID, not metadata->>'quoteRef' —
// memberQuotes.addToQuoteCart (the member quote source) does not stamp a
// quoteRef, so a ref-keyed lookup could never bind a member quote. Row-id +
// dual-space ownership is the non-enumerating member convention
// (removeQuoteItem precedent). For audit/UW rows the display ref is the
// metadata quoteRef when present, else the derived MQC-<id>.
async function loadOwnedQuote(d: DrizzleDb, quoteId: number, userId: number) {
  const [quote] = await d
    .select()
    .from(policyQuotes)
    .where(eq(policyQuotes.id, quoteId))
    .limit(1);
  if (!quote) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Quote not found" });
  }
  // Dual-space ownership (memberQuotes stores policyQuotes.customerId in
  // customers.id space; legacy rows may hold the user id).
  const customer = await resolveSessionCustomer(d, userId);
  const owned =
    quote.customerId === userId ||
    (customer != null && quote.customerId === customer.id);
  if (!owned) {
    // Non-enumerating: a foreign id is indistinguishable from a missing one.
    throw new TRPCError({ code: "NOT_FOUND", message: "Quote not found" });
  }
  const meta = (quote.metadata ?? {}) as Record<string, unknown>;
  const quoteRef =
    typeof meta.quoteRef === "string" && meta.quoteRef.length > 0
      ? meta.quoteRef
      : `MQC-${quote.id}`;
  return { quote, customer, quoteRef };
}

export const memberCheckoutRouter = router({
  /**
   * Read-only checkout summary: the quote as the SERVER recorded it plus an
   * HONEST underwriting preview (would-bind / would-refer) so the member
   * sees the referral state BEFORE paying — no spinning, no fake-approve.
   */
  checkoutSummary: protectedProcedure
    .input(z.object({ quoteId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const { quote, quoteRef } = await loadOwnedQuote(
        d,
        input.quoteId,
        ctx.user.id
      );
      const sumInsured = Number(quote.sumInsured ?? NaN);
      const premium = Number(quote.premiumAmount ?? NaN);

      // W25 (2026-12-04): tiered auto-bind preview replaces flat cap.
      const autoBind = await resolveAutoBindAuthority(d, ctx);
      let uwPreview: "approved" | "would_refer" | "inline_check" = "inline_check";
      if (Number.isFinite(sumInsured) && sumInsured > autoBind.maxSumInsured) {
        const [approved] = await d
          .select({ id: underwritingApplications.id })
          .from(underwritingApplications)
          .where(
            and(
              eq(underwritingApplications.customerId, ctx.user.id),
              eq(underwritingApplications.productId, quote.productId ?? -1),
              eq(underwritingApplications.status, "approved")
            )
          )
          .limit(1);
        uwPreview = approved ? "approved" : "would_refer";
      } else {
        const [approved] = await d
          .select({ id: underwritingApplications.id })
          .from(underwritingApplications)
          .where(
            and(
              eq(underwritingApplications.customerId, ctx.user.id),
              eq(underwritingApplications.productId, quote.productId ?? -1),
              eq(underwritingApplications.status, "approved")
            )
          )
          .limit(1);
        if (approved) uwPreview = "approved";
      }

      return {
        quoteId: quote.id,
        quoteRef,
        status: quote.status,
        productId: quote.productId ?? null,
        productName: quote.productName ?? null,
        sumInsured: Number.isFinite(sumInsured) ? sumInsured : null,
        premiumAmount: Number.isFinite(premium) ? premium : null,
        validUntil: quote.validUntil ?? null,
        uwPreview,
      };
    }),

  /**
   * The member bind: applies the W5-A gate (see header), then atomically
   * consumes the quote and binds the policy with a due premium ledger row.
   * Payment happens afterwards via memberPayments (REAL path).
   */
  bindQuoteForCheckout: protectedProcedure
    .input(
      z.object({
        quoteId: z.number().int().positive(),
        startDate: z.string(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const { quote, quoteRef } = await loadOwnedQuote(
        d,
        input.quoteId,
        ctx.user.id
      );

      if (quote.status !== "pending") {
        throw new TRPCError({
          code: "CONFLICT",
          message: `QUOTE_CONSUMED: quote '${quoteRef}' is no longer pending (status: ${quote.status})`,
        });
      }
      if (quote.validUntil && new Date(quote.validUntil) < new Date()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Quote '${quoteRef}' has expired`,
        });
      }
      const quoteSumInsured = Number(quote.sumInsured ?? NaN);
      const quotePremium = Number(quote.premiumAmount ?? NaN);
      if (
        !Number.isFinite(quoteSumInsured) ||
        quoteSumInsured <= 0 ||
        !Number.isFinite(quotePremium) ||
        quotePremium <= 0
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Quote '${quoteRef}' has no recorded sumInsured/premium — refusing to bind (fail-closed for funds)`,
        });
      }

      // ── Pricing governance gate (W25, 2026-12-04) ──────────────────────
      // Members cannot hold pricing sign-offs. A deviated premium is rejected
      // outright with a "re-quote" instruction — honest, never silently accepted.
      const pricingGov = await checkPricingGovernance(d, quote.id, quotePremium, quote.metadata);
      if (pricingGov.blocked) {
        await d.insert(auditLog).values({
          action: "BIND_PRICING_DEVIATION_DENIED",
          resource: "policy_quote",
          resourceId: String(quote.id),
          agentId: ctx.user?.id ?? null,
          status: "failure",
          metadata: {
            quoteRef,
            quotePremium,
            referencePremium: pricingGov.referencePremium,
            deviationPct: pricingGov.deviationPct,
            reason: pricingGov.reason,
            channel: "member_checkout",
          },
          createdAt: new Date(),
        });
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            `PRICING_GOVERNANCE: ${pricingGov.reason} ` +
            `Please generate a new quote — members cannot approve premium deviations.`,
        });
      }

      // ── W5-A UNDERWRITING GATE (canonical, never bypassed) ─────────────
      // W25 (2026-12-04): tiered auto-bind authority replaces flat ₦50M cap.
      const bindProductId = quote.productId;
      if (bindProductId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Quote '${quoteRef}' has no product — refusing to bind (fail-closed)`,
        });
      }
      const autoBind = await resolveAutoBindAuthority(d, ctx);
      const [uwApproval] = await d
        .select({ id: underwritingApplications.id })
        .from(underwritingApplications)
        .where(
          and(
            eq(underwritingApplications.customerId, ctx.user.id),
            eq(underwritingApplications.productId, bindProductId),
            eq(underwritingApplications.status, "approved")
          )
        )
        .limit(1);
      if (!uwApproval) {
        if (quoteSumInsured > autoBind.maxSumInsured) {
          await d.insert(underwritingApplications).values({
            applicationRef: `UW-REF-CHECKOUT-${quoteRef}`,
            customerId: ctx.user.id,
            productId: bindProductId,
            sumInsured: String(quoteSumInsured),
            status: "referred",
            riskCategory: "referred",
            conditions: [
              `memberCheckout authority cap: sum insured ₦${quoteSumInsured.toLocaleString()} exceeds the ₦${autoBind.maxSumInsured.toLocaleString()} auto-bind limit for ${autoBind.tier} — underwriter review required`,
            ],
            decisionAt: new Date(),
          });
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              `UNDERWRITING_AUTHORITY: sum insured exceeds your auto-bind limit ` +
              `(₦${autoBind.maxSumInsured.toLocaleString()}). This application is referred to an underwriter — ` +
              `your quote stays pending and the referral is visible on your policies page.`,
          });
        }
        const uw = await runUnderwritingCheck({
          customerId: ctx.user.id,
          productId: bindProductId,
          sumInsured: quoteSumInsured,
        });
        if (!uw.approved) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              `UNDERWRITING_REQUIRED: this quote cannot bind without an approved underwriting decision ` +
              `(decision: ${uw.riskCategory}). The application has been recorded for underwriting review.`,
          });
        }
      }

      const startDate = new Date(input.startDate);
      if (Number.isNaN(startDate.getTime())) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid startDate" });
      }
      const endDate = new Date(startDate);
      endDate.setFullYear(endDate.getFullYear() + 1);

      // coverageType from the product row — never hardcoded (W5-A item 1b).
      const [bindProduct] = await d
        .select({ coverageType: insuranceProducts.coverageType })
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, bindProductId))
        .limit(1);
      if (!bindProduct) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Quote '${quoteRef}' references product ${bindProductId} which no longer exists — refusing to bind`,
        });
      }

      // Atomic guarded quote-claim + policy + due-premium insert (same
      // transaction; one policy-number collision retry — bindPolicy pattern).
      const policyValues = (policyNumber: string) => ({
        policyNumber,
        productId: bindProductId,
        customerId: quote.customerId!,
        status: "bound" as const,
        coverageType: bindProduct.coverageType,
        sumInsured: String(quoteSumInsured),
        annualPremium: String(quotePremium),
        startDate,
        endDate,
        renewalDate: endDate,
        metadata: { channel: "member_checkout", quoteRef },
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // 2026-12-04 (W33): pre-bind verification gate (fail-closed identity).
      await assertPreBindVerification(d, {
        customerId: quote.customerId!,
        productId: bindProductId,
        coverageType: bindProduct.coverageType,
      });

      let policy: typeof policies.$inferSelect | undefined;
      let premiumId: number | undefined;
      for (let attempt = 0; attempt < 2 && !policy; attempt++) {
        try {
          await d.transaction(async tx => {
            const claimed = await tx
              .update(policyQuotes)
              .set({ status: "converted", updatedAt: new Date() })
              .where(
                and(
                  eq(policyQuotes.id, quote.id),
                  eq(policyQuotes.customerId, quote.customerId!),
                  eq(policyQuotes.status, "pending")
                )
              )
              .returning({ id: policyQuotes.id });
            if (!claimed[0]) {
              throw new TRPCError({
                code: "CONFLICT",
                message: `QUOTE_CONSUMED: quote '${quoteRef}' is no longer pending — concurrent or duplicate bind rejected`,
              });
            }
            const [p] = await tx
              .insert(policies)
              .values(policyValues(genPolicyNumber()))
              .returning();
            // The DUE premium ledger row the REAL
            // memberPayments.initiatePremiumPayment will collect against.
            const [due] = await tx
              .insert(premiums)
              .values({
                policyId: p.id,
                customerId: quote.customerId!,
                premiumRef: `PRM-${p.policyNumber}`,
                amount: String(quotePremium),
                dueDate: startDate,
                status: "due",
              })
              .returning({ id: premiums.id });
            premiumId = due.id;
            policy = p;
          });
        } catch (err) {
          if (err instanceof TRPCError) throw err;
          const pgCode =
            (err as { code?: string; cause?: { code?: string } })?.code ??
            (err as { cause?: { code?: string } })?.cause?.code;
          if (pgCode !== "23505" || attempt === 1) throw err;
        }
      }
      if (!policy || premiumId == null) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Policy number allocation failed",
        });
      }

      await d.insert(policyWorkflowEvents).values({
        policyId: policy.id,
        eventType: "policy.bound",
        fromStatus: "quoted",
        toStatus: "bound",
        triggeredBy: ctx.user.id,
        payload: { quoteRef, channel: "member_checkout" },
      });
      // journey-activities' exported emitFluvioEvent is (topic, payload) —
      // insuranceWorkflows' 3-arg helper is file-local, so the payload
      // carries the eventType here (same wire shape as bindPolicy's event).
      await emitFluvioEvent("policy-events", {
        eventType: "policy.bound",
        policyId: policy.id,
        policyNumber: policy.policyNumber,
        quoteRef,
        channel: "member_checkout",
      });
      await writeAuditLog({
        agentId: 0,
        action: "POLICY_BOUND",
        resource: "policy",
        resourceId: String(policy.id),
        status: "success",
        metadata: {
          agentCode: "system",
          channel: "member_checkout",
          quoteRef,
          boundByUserId: ctx.user.id,
          policyNumber: policy.policyNumber,
        },
      });

      return {
        policyId: policy.id,
        policyNumber: policy.policyNumber,
        premiumId,
        premiumAmount: quotePremium,
        status: "bound" as const,
        nextStep: "payment" as const,
      };
    }),

  /**
   * Post-payment sync: the UI calls the REAL memberPayments.verifyPremiumPayment
   * after the Paystack callback; this mutation then observes the due-premium
   * flip to "paid" and sends the ONE-TIME payment_confirmation notification
   * (idempotent on the payment reference — never double-notified). Returns
   * the honest final checkout state for the quote.
   */
  syncCheckoutStatus: protectedProcedure
    .input(z.object({ quoteId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      // Ownership re-checked on every sync (a ref never discloses foreign state).
      const { quote, quoteRef } = await loadOwnedQuote(
        d,
        input.quoteId,
        ctx.user.id
      );

      const [policy] = await d
        .select()
        .from(policies)
        .where(sql`${policies.metadata}::jsonb ->> 'quoteRef' = ${quoteRef}`)
        .limit(1);
      const [duePremium] = policy
        ? await d
            .select()
            .from(premiums)
            .where(eq(premiums.policyId, policy.id))
            .orderBy(desc(premiums.id))
            .limit(1)
        : [undefined];

      const paymentState = !policy
        ? "not_bound"
        : duePremium?.status === "paid"
          ? "paid"
          : "unpaid";

      // One-time payment_confirmation notification (idempotent on premiumRef).
      if (policy && duePremium?.status === "paid") {
        const marker = `checkout_payment_confirmed:${duePremium.premiumRef}`;
        const [existing] = await d
          .select({ id: notifications.id })
          .from(notifications)
          .where(
            and(
              eq(notifications.userId, ctx.user.id),
              sql`${notifications.metadata}::jsonb ->> 'checkoutMarker' = ${marker}`
            )
          )
          .limit(1);
        if (!existing) {
          await d.insert(notifications).values({
            userId: ctx.user.id,
            type: "payment_confirmation",
            title: "Payment confirmed",
            message: `Your premium payment for policy ${policy.policyNumber} is confirmed. Your policy documents are available electronically on your policy page.`,
            channel: "in_app",
            status: "pending",
            metadata: {
              checkoutMarker: marker,
              policyId: policy.id,
              policyNumber: policy.policyNumber,
              premiumRef: duePremium.premiumRef,
              paymentRef: duePremium.paymentRef ?? null,
            },
          });
        }
      }

      // Referral visibility: latest UW application for this member+product.
      let underwriting: string | null = null;
      if (quote.productId != null) {
        const [app] = await d
          .select({ status: underwritingApplications.status })
          .from(underwritingApplications)
          .where(
            and(
              eq(underwritingApplications.customerId, ctx.user.id),
              eq(underwritingApplications.productId, quote.productId)
            )
          )
          .orderBy(desc(underwritingApplications.id))
          .limit(1);
        underwriting = app?.status ?? null;
      }

      logger.info(
        `[MemberCheckout] sync ${quoteRef}: quote=${quote.status} payment=${paymentState} uw=${underwriting ?? "none"}`
      );
      return {
        quoteId: quote.id,
        quoteRef,
        quoteStatus: quote.status,
        policyId: policy?.id ?? null,
        policyNumber: policy?.policyNumber ?? null,
        policyStatus: policy?.status ?? null,
        premiumId: duePremium?.id ?? null,
        premiumStatus: duePremium?.status ?? null,
        paymentState: paymentState as "not_bound" | "unpaid" | "paid",
        underwriting,
      };
    }),
});
