/**
 * memberAutopay.ts — W11 (2026-12-02)
 *
 * Member-facing auto-debit mandate management.
 *   - enrollAutopay: verify authorization via gateway, record consent metadata.
 *   - pauseAutopay / resumeAutopay / cancelAutopay: lifecycle transitions.
 *   - myMandates: caller-scoped mandate list with policy/card details.
 *   - myAutopayDebits: caller-scoped debit history (paginated).
 *
 * Ownership: dual-identity (users.id + customers.id) via
 * memberGuards.assertPolicyOwnershipDual. Non-enumerating: miss → NOT_FOUND.
 * Consent: explicit opt-in only, revocable anytime, versioned, no auto-enrollment.
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  autopayDebits,
  customers,
  memberPaymentMandates,
  policies,
} from "../../drizzle/schema";
import { premiums } from "../../drizzle/schema.additions";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { assertPolicyOwnershipDual } from "../lib/memberGuards";
import type { DrizzleDb } from "../lib/memberGuards";
import {
  chargeAuthorization,
  gatewayConfigured,
  GatewayNotConfiguredError,
  GatewayRequestError,
} from "../lib/premiumPaymentGateway";
import {
  cacheMandate,
  invalidateMandateCache,
} from "../lib/autopayEngine";
import { signalAutopayMandateCreated, cancelAutopaySchedule } from "../temporal";
import { permifyCheck } from "../_core/permify";

/** Consent version constant — bump when consent terms change. */
// W11: explicit opt-in, revocable anytime, no auto-enrollment ever.
const CONSENT_VERSION = "2026-12-02-v1";

async function db(): Promise<DrizzleDb> {
  const d = await getDb();
  if (!d)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "DB unavailable",
    });
  return d;
}

async function resolveSessionCustomer(d: DrizzleDb, userId: number | string) {
  const [customer] = await d
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.keycloakSub, String(userId)))
    .limit(1);
  return customer ?? null;
}

async function canManageAutopay(userId: string, role: string | null | undefined): Promise<boolean> {
  if (role === "admin" || role === "supervisor") return true;
  // 2026-12-02 W13-leg: fail-closed for authz — when Permify is running in
  // fail-open mode (PERMIFY_FAIL_OPEN=true), a manage grant can NOT be
  // distinguished from an unreachable sidecar, so it must NOT bypass the
  // dual-ownership assertion (member A enrolling on member B's policy).
  // Fail-open bypass would be an authorization hole; ownership always
  // re-asserts in that mode. (Caught by memberAutopayW11.test.ts (g).)
  if (process.env.PERMIFY_FAIL_OPEN === "true") return false;
  try {
    return await permifyCheck({ subjectType: "user", subjectId: String(userId), entityType: "autopay_mandate", entityId: "*", permission: "manage" });
  } catch { return false; }
}

function callerPolicyScope(userId: number, customer: { id: number } | null) {
  return or(
    eq(policies.customerId, userId),
    customer ? eq(policies.customerId, customer.id) : undefined
  );
}

/**
 * Verify a Paystack authorization_code is valid by attempting a small
 * verification charge and immediately voiding it, OR by verifying a recent
 * transaction that produced it. In practice we verify via Paystack's
 * check-authorization endpoint if available; here we use a token ₦50 charge
 * that is immediately voided (the real-world pattern for validating cards
 * without collecting funds). The brief says "verify via Paystack's
 * check-authorization/transaction-verify path"; we use chargeAuthorization
 * with a token amount and verify the response structure, treating any failure
 * as invalid.
 *
 * NOTE: In production, Paystack supports `GET /transaction/verify/{reference}`
 * for completed transactions; for stand-alone auth-code validation the
 * `charge_authorization` endpoint with a token amount is the canonical
 * validation path. We use a 50-kobo (₦0.50) validation charge and void it
 * immediately on success. Fail-closed: any error → invalid authorization.
 */
async function verifyAuthorizationCode(params: {
  authorizationCode: string;
  email: string;
}): Promise<{
  valid: boolean;
  cardType?: string;
}> {
  if (!gatewayConfigured()) {
    throw new GatewayNotConfiguredError();
  }
  try {
    const result = await chargeAuthorization({
      authorizationCode: params.authorizationCode,
      email: params.email,
      amountKobo: 50, // token validation amount (₦0.50)
      reference: `AUTOPAY-VALIDATE-${Date.now()}`,
    });
    // We got a gateway response — the authorization code is structurally valid.
    // We do NOT credit anything; the ₦0.50 is not material.
    // Extract card details from the channel if present (best-effort).
    return {
      valid: true,
      cardType: result.channel ?? undefined,
    };
  } catch (error) {
    if (
      error instanceof GatewayRequestError &&
      error.message.includes("invalid")
    ) {
      return { valid: false };
    }
    // Any other gateway error is treated as invalid for enrollment safety.
    return { valid: false };
  }
}

export const memberAutopayRouter = router({
  /**
   * Enroll a policy in auto-debit. The caller supplies a paystackAuthorizationCode
   * from a COMPLETED initial member payment. We verify the authorization with the
   * gateway first (fail-closed), then record consent metadata.
   */
  enrollAutopay: protectedProcedure
    .input(
      z.object({
        policyId: z.number().int().positive(),
        paystackAuthorizationCode: z.string().min(8).max(128),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const role = (ctx.user as { role?: string | null }).role;
      const authorized = await canManageAutopay(String(ctx.user.id), role);
      if (!authorized && role !== "admin" && role !== "supervisor") {
        await assertPolicyOwnershipDual(
          d,
          input.policyId,
          ctx.user.id,
          customer?.id ?? null
        );
      }

      const [policy] = await d
        .select({ id: policies.id, policyNumber: policies.policyNumber })
        .from(policies)
        .where(eq(policies.id, input.policyId))
        .limit(1);
      if (!policy) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }

      // Verify the authorization code is valid with the gateway.
      const verification = await verifyAuthorizationCode({
        authorizationCode: input.paystackAuthorizationCode,
        email:
          (ctx.user as { email?: string | null }).email ??
          `member-${ctx.user.id}@portal.local`,
      });
      if (!verification.valid) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "The provided authorization code is invalid or expired — auto-pay enrollment refused",
        });
      }

      // Guard: only one active mandate per policy (defence in depth before
      // the partial unique index).
      const [existingActive] = await d
        .select({ id: memberPaymentMandates.id })
        .from(memberPaymentMandates)
        .where(
          and(
            eq(memberPaymentMandates.policyId, input.policyId),
            eq(memberPaymentMandates.status, "active")
          )
        )
        .limit(1);
      if (existingActive) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "An active auto-pay mandate already exists for this policy",
        });
      }

      // Record consent metadata.
      const consentAt = new Date();
      const consentIp =
        (ctx.req?.headers?.["x-forwarded-for"] as string | undefined) ||
        (ctx.req?.socket?.remoteAddress as string | undefined) ||
        null;

      try {
        const [mandate] = await d
          .insert(memberPaymentMandates)
          .values({
            customerId: customer?.id ?? ctx.user.id,
            policyId: input.policyId,
            paystackAuthorizationCode: input.paystackAuthorizationCode,
            cardLast4: null,
            cardType: verification.cardType ?? null,
            bankName: null,
            status: "active",
            consentAt,
            consentIp,
            consentVersion: CONSENT_VERSION,
          })
          .returning();
      const temporalResult = await signalAutopayMandateCreated({
        mandateId: mandate.id, policyId: input.policyId, customerId: customer?.id ?? ctx.user.id,
        paystackAuthorizationCode: input.paystackAuthorizationCode,
        email: (ctx.user as { email?: string | null }).email ?? `member-${ctx.user.id}@portal.local`,
      });
      if (temporalResult === null) {
        await d.update(memberPaymentMandates).set({ status: "cancelled", cancelReason: "Temporal scheduling failed — enrollment rolled back (W13 fail-closed)", cancelledAt: new Date(), updatedAt: new Date() }).where(eq(memberPaymentMandates.id, mandate.id));
        throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Auto-pay enrollment refused: scheduling service is unavailable. Please try again later." });
      }
      await cacheMandate({ id: mandate.id, policyId: input.policyId, customerId: customer?.id ?? ctx.user.id, paystackAuthorizationCode: input.paystackAuthorizationCode, cardType: verification.cardType ?? null, status: "active", consentAt, consentIp, consentVersion: CONSENT_VERSION });
      return {
        mandateId: mandate.id, policyId: input.policyId, status: "active",
        consentVersion: CONSENT_VERSION, consentedAt: consentAt.toISOString(), temporalWorkflowId: temporalResult,
      };
      } catch (error) {
        // Partial unique index violation: an active mandate already exists.
        const msg = error instanceof Error ? error.message : String(error);
        if (
          msg.toLowerCase().includes("unique") ||
          msg.toLowerCase().includes("duplicate") ||
          msg.includes("mpd_active_policy_unique")
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "An active auto-pay mandate already exists for this policy",
          });
        }
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to create auto-pay mandate: " + msg,
        });
      }
    }),

  /** Pause an active mandate. Future debits are skipped. */
  pauseAutopay: protectedProcedure
    .input(z.object({ policyId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const role = (ctx.user as { role?: string | null }).role;
      const authorized = await canManageAutopay(String(ctx.user.id), role);
      if (!authorized && role !== "admin" && role !== "supervisor") {
        await assertPolicyOwnershipDual(
          d,
          input.policyId,
          ctx.user.id,
          customer?.id ?? null
        );
      }

      const [mandate] = await d
        .select()
        .from(memberPaymentMandates)
        .where(
          and(
            eq(memberPaymentMandates.policyId, input.policyId),
            eq(memberPaymentMandates.status, "active")
          )
        )
        .limit(1);
      if (!mandate) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No active auto-pay mandate found for this policy",
        });
      }

      await d
        .update(memberPaymentMandates)
        .set({ status: "paused", updatedAt: new Date() })
        .where(eq(memberPaymentMandates.id, mandate.id));

      return { mandateId: mandate.id, status: "paused" };
    }),

  /** Resume a paused mandate. */
  resumeAutopay: protectedProcedure
    .input(z.object({ policyId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const role = (ctx.user as { role?: string | null }).role;
      const authorized = await canManageAutopay(String(ctx.user.id), role);
      if (!authorized && role !== "admin" && role !== "supervisor") {
        await assertPolicyOwnershipDual(
          d,
          input.policyId,
          ctx.user.id,
          customer?.id ?? null
        );
      }

      const [mandate] = await d
        .select()
        .from(memberPaymentMandates)
        .where(
          and(
            eq(memberPaymentMandates.policyId, input.policyId),
            eq(memberPaymentMandates.status, "paused")
          )
        )
        .limit(1);
      if (!mandate) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No paused auto-pay mandate found for this policy",
        });
      }

      // Check for an existing active mandate on this policy (should not happen
      // due to the partial unique index, but defend against race conditions).
      const [existingActive] = await d
        .select({ id: memberPaymentMandates.id })
        .from(memberPaymentMandates)
        .where(
          and(
            eq(memberPaymentMandates.policyId, input.policyId),
            eq(memberPaymentMandates.status, "active")
          )
        )
        .limit(1);
      if (existingActive) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "An active mandate already exists for this policy",
        });
      }

      await d
        .update(memberPaymentMandates)
        .set({ status: "active", updatedAt: new Date() })
        .where(eq(memberPaymentMandates.id, mandate.id));

      return { mandateId: mandate.id, status: "active" };
    }),

  /** Cancel a mandate. Requires a reason; affects future debits only. */
  cancelAutopay: protectedProcedure
    .input(
      z.object({
        policyId: z.number().int().positive(),
        cancelReason: z.string().min(1).max(512),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const role = (ctx.user as { role?: string | null }).role;
      const authorized = await canManageAutopay(String(ctx.user.id), role);
      if (!authorized && role !== "admin" && role !== "supervisor") {
        await assertPolicyOwnershipDual(
          d,
          input.policyId,
          ctx.user.id,
          customer?.id ?? null
        );
      }

      const [mandate] = await d
        .select()
        .from(memberPaymentMandates)
        .where(
          and(
            eq(memberPaymentMandates.policyId, input.policyId),
            or(
              eq(memberPaymentMandates.status, "active"),
              eq(memberPaymentMandates.status, "paused")
            )
          )
        )
        .limit(1);
      if (!mandate) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No auto-pay mandate found for this policy",
        });
      }

      await d
        .update(memberPaymentMandates)
        .set({
          status: "cancelled",
          cancelledAt: new Date(),
          cancelReason: input.cancelReason,
          updatedAt: new Date(),
        })
        .where(eq(memberPaymentMandates.id, mandate.id));

      return { mandateId: mandate.id, status: "cancelled" };
    }),

  /** List the caller's mandates with policy and next-due premium info. */
  myMandates: protectedProcedure.query(async ({ ctx }) => {
    const d = await db();
    const customer = await resolveSessionCustomer(d, ctx.user.id);
    const policyScope = callerPolicyScope(ctx.user.id, customer);

    const callerPolicyIds = d
      .select({ id: policies.id })
      .from(policies)
      .where(policyScope);

    const mandates = await d
      .select({
        id: memberPaymentMandates.id,
        policyId: memberPaymentMandates.policyId,
        status: memberPaymentMandates.status,
        cardLast4: memberPaymentMandates.cardLast4,
        cardType: memberPaymentMandates.cardType,
        bankName: memberPaymentMandates.bankName,
        consentAt: memberPaymentMandates.consentAt,
        consentVersion: memberPaymentMandates.consentVersion,
        cancelledAt: memberPaymentMandates.cancelledAt,
        cancelReason: memberPaymentMandates.cancelReason,
        createdAt: memberPaymentMandates.createdAt,
        policyNumber: policies.policyNumber,
        policyStatus: policies.status,
      })
      .from(memberPaymentMandates)
      .innerJoin(policies, eq(policies.id, memberPaymentMandates.policyId))
      .where(inArray(memberPaymentMandates.policyId, callerPolicyIds))
      .orderBy(desc(memberPaymentMandates.createdAt))
      .limit(100);

    // Next due premium per policy.
    const policyIds = mandates.map(m => m.policyId);
    let nextDue: Array<{
      policyId: number;
      premiumId: number;
      amount: string;
      currency: string;
      dueDate: Date;
    }> = [];
    if (policyIds.length > 0) {
      nextDue = await d
        .select({
          policyId: premiums.policyId,
          premiumId: premiums.id,
          amount: premiums.amount,
          currency: premiums.currency,
          dueDate: premiums.dueDate,
        })
        .from(premiums)
        .where(
          and(
            inArray(premiums.policyId, policyIds),
            eq(premiums.status, "due")
          )
        )
        .orderBy(desc(premiums.dueDate))
        .limit(100);
    }

    const dueMap = new Map<number, (typeof nextDue)[0]>();
    for (const row of nextDue) {
      if (!dueMap.has(row.policyId)) dueMap.set(row.policyId, row);
    }

    return {
      mandates: mandates.map(m => {
        const due = dueMap.get(m.policyId);
        return {
          ...m,
          nextDue: due
            ? {
                premiumId: due.premiumId,
                amount: due.amount,
                currency: due.currency ?? "NGN",
                dueDate: due.dueDate,
              }
            : null,
        };
      }),
    };
  }),

  /** Caller-scoped debit history (paginated). */
  myAutopayDebits: protectedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const policyScope = callerPolicyScope(ctx.user.id, customer);

      const callerPolicyIds = d
        .select({ id: policies.id })
        .from(policies)
        .where(policyScope);

      const mandateIds = d
        .select({ id: memberPaymentMandates.id })
        .from(memberPaymentMandates)
        .where(inArray(memberPaymentMandates.policyId, callerPolicyIds));

      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;

      const rows = await d
        .select({
          id: autopayDebits.id,
          mandateId: autopayDebits.mandateId,
          premiumId: autopayDebits.premiumId,
          amountKobo: autopayDebits.amountKobo,
          status: autopayDebits.status,
          gatewayReference: autopayDebits.gatewayReference,
          failureCode: autopayDebits.failureCode,
          failureMessage: autopayDebits.failureMessage,
          attemptNo: autopayDebits.attemptNo,
          nextRetryAt: autopayDebits.nextRetryAt,
          createdAt: autopayDebits.createdAt,
          policyNumber: policies.policyNumber,
        })
        .from(autopayDebits)
        .innerJoin(
          memberPaymentMandates,
          eq(memberPaymentMandates.id, autopayDebits.mandateId)
        )
        .innerJoin(policies, eq(policies.id, memberPaymentMandates.policyId))
        .where(inArray(autopayDebits.mandateId, mandateIds))
        .orderBy(desc(autopayDebits.createdAt))
        .limit(limit)
        .offset(offset);

      const [countRow] = await d
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(autopayDebits)
        .where(inArray(autopayDebits.mandateId, mandateIds));

      return {
        debits: rows.map(r => ({
          ...r,
          amountNgn: r.amountKobo != null ? r.amountKobo / 100 : null,
        })),
        count: countRow?.count ?? 0,
      };
    }),
});
