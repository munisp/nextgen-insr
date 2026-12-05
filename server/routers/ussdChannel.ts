/**
 * 2026-12-01 (W8-B): USSD channel boundary router.
 *
 * Backs the Go telco gateway (services/go/ussd-gateway) with REAL member
 * operations — policy status, premium payment initiation, FNOL claim filing,
 * KYC status. NO USSD-local shortcuts: every write delegates to the same
 * server surfaces the web app uses (insuranceWorkflowsRouter /
 * memberPaymentsRouter via createCaller with the resolved member context).
 *
 * CHANNEL AUTH MODEL (fail-closed):
 *   - Caller must be service-authenticated (Authorization: Bearer
 *     MONOLITH_SERVICE_TOKEN → ctx.serviceAuth === true). No member session
 *     exists on a USSD channel; the gateway is the trusted telco boundary.
 *   - Member identity is resolved server-side from the VERIFIED phone number
 *     the telco presents (customers.phone → customers.keycloakSub → users).
 *     Unresolvable phone → NOT_FOUND with a non-enumerating message.
 *   - Policy ownership is proven via memberGuards.assertPolicyOwnershipDual
 *     before any policy data is returned or written.
 *
 * IDEMPOTENCY: USSD callbacks replay the full session text on telco retries
 * with the SAME sessionId. FNOL dedups on claims.metadata->>'ussdSessionId';
 * premium initiation reuses the caller-supplied idempotency key, which the
 * gateway derives from the sessionId (ussd-<sessionId>).
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { insuranceWorkflowsRouter } from "./insuranceWorkflows";
import { memberPaymentsRouter } from "./memberPayments";
import { usageCoverRouter } from "./innovationRouters";
import { claims, customers, kycSessions, policies, premiums, users } from "../../drizzle/schema";
import type { TrpcContext } from "../_core/context";
import { publicProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { assertPolicyOwnershipDual } from "../lib/memberGuards";

/**
 * 2026-12-01 (W8-B fix2, B5): repo-standard drizzle handle type — the same
 * convention as insuranceWorkflows.ts:200 / claimSettlement.ts:59.
 */
type DbHandle = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Channel boundary: service-authenticated callers only (never public web). */
const ussdServiceProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.serviceAuth !== true) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "USSD channel requires service authentication",
    });
  }
  return next({ ctx });
});

interface ResolvedMember {
  userId: number;
  customerId: number;
  user: typeof users.$inferSelect;
}

/**
 * Resolve a telco-presented MSISDN to a real member. Phone is verified by
 * the telco (SIM-bound); we bind it to the customer's registered phone.
 * Tries the common Nigerian formats (+234…, 234…, 0…).
 */
async function resolveMemberByPhone(
  d: DbHandle,
  phoneNumber: string
): Promise<ResolvedMember> {
  const digits = phoneNumber.replace(/[^\d+]/g, "");
  const local = digits.replace(/^\+?234/, "0");
  const candidates = Array.from(
    new Set([phoneNumber, digits, `+${digits}`, local, `+234${local.slice(1)}`, `234${local.slice(1)}`])
  );
  const rows = await d
    .select()
    .from(customers)
    .where(inArray(customers.phone, candidates))
    .limit(1);
  const customer = rows[0];
  if (!customer?.keycloakSub) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "No member account is registered for this phone number",
    });
  }
  const userId = Number(customer.keycloakSub);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "No member account is registered for this phone number",
    });
  }
  const [user] = await d.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "No member account is registered for this phone number",
    });
  }
  return { userId, customerId: customer.id, user };
}

/** Resolve a policy for a member and PROVE ownership (dual user/customer space). */
async function resolveOwnedPolicy(
  d: DbHandle,
  member: ResolvedMember,
  policyNumber: string
) {
  const [policy] = await d
    .select()
    .from(policies)
    .where(eq(policies.policyNumber, policyNumber.trim()))
    .limit(1);
  if (!policy) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found for this account" });
  }
  // Throws NOT_FOUND unless the member owns the policy in either space.
  await assertPolicyOwnershipDual(d, policy.id, member.userId, member.customerId);
  return policy;
}

/** Synthetic member context for delegated createCaller calls: the SAME ctx
 * plus the channel-resolved member as ctx.user. */
function asMemberCtx(ctx: TrpcContext, member: ResolvedMember): TrpcContext {
  return { ...ctx, user: member.user };
}

export const ussdChannelRouter = router({
  /** Real policy status for a verified phone + policy number. */
  policyStatus: ussdServiceProcedure
    .input(
      z.object({
        phoneNumber: z.string().min(7).max(20),
        policyNumber: z.string().min(3).max(64),
      })
    )
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const member = await resolveMemberByPhone(d, input.phoneNumber);
      const policy = await resolveOwnedPolicy(d, member, input.policyNumber);
      return {
        policyNumber: policy.policyNumber,
        status: policy.status,
        startDate: policy.startDate,
        endDate: policy.endDate,
        sumInsured: policy.sumInsured,
        annualPremium: policy.annualPremium,
      };
    }),

  /** Real KYC status for a verified phone (latest session, honest "none"). */
  kycStatus: ussdServiceProcedure
    .input(z.object({ phoneNumber: z.string().min(7).max(20) }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const member = await resolveMemberByPhone(d, input.phoneNumber);
      const [session] = await d
        .select({ status: kycSessions.status, createdAt: kycSessions.createdAt })
        .from(kycSessions)
        .where(eq(kycSessions.customerId, member.customerId))
        .orderBy(desc(kycSessions.createdAt))
        .limit(1);
      return {
        status: session?.status ?? "none",
        message: session
          ? `Your KYC verification status: ${session.status}`
          : "No KYC verification session exists for this account",
      };
    }),

  /**
   * Initiate a REAL premium payment for the next due ledger row, via the
   * member payment surface (server-side amount from the premiums ledger,
   * gateway-gated fail-closed, mandatory idempotency key). USSD only
   * INITIATES — checkout completes in the member portal/app via the
   * returned authorizationUrl; the reference is shown to the member.
   */
  payPremium: ussdServiceProcedure
    .input(
      z.object({
        phoneNumber: z.string().min(7).max(20),
        policyNumber: z.string().min(3).max(64),
        idempotencyKey: z.string().min(8).max(128),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const member = await resolveMemberByPhone(d, input.phoneNumber);
      const policy = await resolveOwnedPolicy(d, member, input.policyNumber);
      const due = await d
        .select()
        .from(premiums)
        .where(
          and(
            eq(premiums.policyId, policy.id),
            inArray(premiums.status, ["due", "overdue", "pending"])
          )
        )
        .orderBy(premiums.dueDate)
        .limit(1);
      const duePremium = due[0];
      if (!duePremium) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No due premium exists for this policy",
        });
      }
      const caller = memberPaymentsRouter.createCaller(asMemberCtx(ctx, member));
      const result = await caller.initiatePremiumPayment({
        policyId: policy.id,
        premiumId: duePremium.id,
        idempotencyKey: input.idempotencyKey,
      });
      return {
        reference: result.reference,
        authorizationUrl: result.authorizationUrl ?? null,
        amount: duePremium.amount,
        currency: duePremium.currency,
        premiumRef: duePremium.premiumRef,
        idempotent: result.idempotent === true,
      };
    }),

  /**
   * FNOL claim filing via the ONE real claims surface
   * (insuranceWorkflows.fileClaim): member-level eligibility (no staff
   * override), pending-KYC block, duplicate-claim and doc-hash dedup, policy
   * window validation — all enforced server-side there. Session-keyed
   * idempotency: a telco retry with the same sessionId returns the SAME
   * claim and never files twice.
   *
   * Honest limitation: incidentDate is recorded as the server date (USSD
   * cannot reliably collect dates); the description notes the channel and
   * the adjuster confirms the actual date during adjudication.
   */
  fileClaimFnol: ussdServiceProcedure
    .input(
      z.object({
        phoneNumber: z.string().min(7).max(20),
        policyNumber: z.string().min(3).max(64),
        claimType: z.string().min(2).max(64),
        claimedAmount: z.number().positive().max(999_999_999),
        incidentDescription: z.string().min(5).max(1000),
        sessionId: z.string().min(4).max(128),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const member = await resolveMemberByPhone(d, input.phoneNumber);
      const policy = await resolveOwnedPolicy(d, member, input.policyNumber);

      // Session-keyed idempotency: has this USSD session already filed?
      const [existing] = await d
        .select({
          id: claims.id,
          claimNumber: claims.claimNumber,
          status: claims.status,
        })
        .from(claims)
        .where(
          and(
            eq(claims.claimantId, member.userId),
            eq(claims.policyId, policy.id),
            sql`${claims.metadata}->>'ussdSessionId' = ${input.sessionId}`
          )
        )
        .limit(1);
      if (existing) {
        return {
          claimId: existing.id,
          claimNumber: existing.claimNumber,
          status: existing.status,
          idempotent: true,
        };
      }

      const caller = insuranceWorkflowsRouter.createCaller(asMemberCtx(ctx, member));
      const incidentDate = new Date().toISOString().slice(0, 10);
      const result = await caller.fileClaim({
        policyId: policy.id,
        claimType: input.claimType,
        incidentDate,
        claimedAmount: input.claimedAmount,
        incidentDescription: `[USSD FNOL ${input.sessionId}] ${input.incidentDescription} (incident date recorded as report date ${incidentDate}; adjuster to confirm actual date)`,
      });

      const claimId = result.claim?.id;
      if (claimId) {
        // Stamp the session idempotency key onto the new claim's metadata.
        // 2026-12-01 (W8-B fix2): typed read-merge-write (no SQL fragment,
        // no cast). The write-once key is stamped immediately after insert
        // by this same request, so the read-modify-write window is benign.
        try {
          const [fresh] = await d
            .select({ metadata: claims.metadata })
            .from(claims)
            .where(eq(claims.id, claimId))
            .limit(1);
          const base =
            fresh?.metadata && typeof fresh.metadata === "object" && !Array.isArray(fresh.metadata)
              ? { ...(fresh.metadata as Record<string, unknown>) }
              : {};
          await d
            .update(claims)
            .set({
              metadata: { ...base, ussdSessionId: input.sessionId, channel: "ussd" },
            })
            .where(eq(claims.id, claimId));
        } catch (err: unknown) {
          console.error("[ussdChannel] metadata stamp failed (non-blocking):", err);
        }
      }
      return {
        claimId: claimId ?? null,
        claimNumber: result.claimNumber ?? null,
        status: "submitted",
        idempotent: false,
      };
    }),

  /**
   * W43 (2026-12-04): conversational FNOL terminal submit. The USSD/WhatsApp
   * gateway drives the pure state machine in server/lib/conversationalFnol.ts
   * turn-by-turn (policy → date → description → amount → confirm); when the
   * member confirms with "1", the gateway calls this ONCE with the validated
   * payload. Unlike fileClaimFnol, the incident date is the REAL
   * member-entered date (validated: not future, ≤365d old) — closing the
   * fileClaimFnol honest limitation.
   *
   * Idempotency: dedupKey derived from sessionId reuses the W15/W18 claims
   * dedup — a telco retry of the terminal submit NEVER files twice. All
   * filing gates (lifecycle window, waiting period, grace-hold, dedup,
   * doc-hash) stay intact in insuranceWorkflows.fileClaim.
   */
  fnolSubmit: ussdServiceProcedure
    .input(
      z.object({
        phoneNumber: z.string().min(7).max(20),
        policyNumber: z.string().min(3).max(64),
        claimType: z.string().min(2).max(64),
        // ISO YYYY-MM-DD produced by conversationalFnol.parseIncidentDate.
        incidentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        claimedAmount: z.number().positive().max(50_000_000_000),
        incidentDescription: z.string().min(5).max(4000),
        sessionId: z.string().min(4).max(128),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const member = await resolveMemberByPhone(d, input.phoneNumber);
      const policy = await resolveOwnedPolicy(d, member, input.policyNumber);
      const caller = insuranceWorkflowsRouter.createCaller(asMemberCtx(ctx, member));
      // dedupKey needs ≥16 chars; pad short session ids deterministically.
      const dedupKey = `fnol-${input.sessionId}`.padEnd(16, "0").slice(0, 64);
      const result = await caller.fileClaim({
        policyId: policy.id,
        claimType: input.claimType,
        incidentDate: input.incidentDate,
        claimedAmount: input.claimedAmount,
        incidentDescription: `[conversational FNOL ${input.sessionId}] ${input.incidentDescription}`,
        dedupKey,
      });
      return {
        claimId: result.claim?.id ?? null,
        claimNumber: result.claimNumber ?? null,
        status: "submitted",
      };
    }),

  /**
   * W37 (2026-12-04): pay-per-day sachet cover activation over USSD.
   * Delegates to usageCover.activateCover (W37: server-side sachet pricing
   * from the real rating table, ownership + double-cover guard enforced
   * there). idempotencyKey = USSD session id, so telco retries return the
   * SAME activation and never double-activate.
   */
  activateUsageCover: ussdServiceProcedure
    .input(
      z.object({
        phoneNumber: z.string().min(7).max(20),
        policyNumber: z.string().min(3).max(64),
        days: z.number().int().min(1).max(30),
        idempotencyKey: z.string().min(8).max(128),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await getDb();
      if (!d) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const member = await resolveMemberByPhone(d, input.phoneNumber);
      const policy = await resolveOwnedPolicy(d, member, input.policyNumber);
      const caller = usageCoverRouter.createCaller(asMemberCtx(ctx, member));
      const result = await caller.activateCover({
        policyId: policy.id,
        coverType: "day",
        clientActivationId: input.idempotencyKey,
        days: input.days,
      });
      return {
        activationId: result.activationId,
        status: result.status,
        expiresAt: result.expiresAt,
        idempotent: result.idempotent === true,
        // Present on fresh activations (priced server-side in W37); absent
        // on idempotent replays — the caller shows it only when present.
        premiumNGN: "premiumNGN" in result ? result.premiumNGN : null,
      };
    }),
});
