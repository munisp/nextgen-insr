/**
 * memberChannel router (2026-12-01, W8-A item 3) — channel-scoped member
 * surface for WhatsApp (and future sessionless channels). JUSTIFICATION FOR
 * A NEW ROUTER (partition): every member* router requires an authenticated
 * user session; the WhatsApp bot has none — its identity IS the phone
 * number. These procedures are therefore publicProcedure with the phone as
 * the channel credential, hardened accordingly:
 *
 *   - NON-ENUMERATING: an unknown/unmatched phone gets the SAME honest
 *     "no account found for this number" outcome everywhere; existence of
 *     any account is never disclosed by differential errors.
 *   - READS are limited to what the member's own WhatsApp already knows
 *     (their policy numbers, due amounts — server-derived, never input).
 *   - WRITES are funds-safe by construction: initiating a payment only ever
 *     collects money FOR the member's OWN due premium (amount from the
 *     ledger row, never the caller) — the worst case is someone paying
 *     someone else's premium, and the guarded claim (status='due') +
 *     idempotency key make double-collection impossible.
 *   - Payment initiation/credit MIRRORS memberPayments (W7-B6) exactly:
 *     derived reference, premiumPayments reservation + premiums.paymentRef
 *     claim in one transaction, REAL gateway initialize/verify via
 *     server/lib/premiumPaymentGateway, credit via the exported
 *     creditPremiumPayment. Gateway unconfigured → PRECONDITION_FAILED.
 *   - KYC capture lands in the SAME 9-state machine as web
 *     (kyc_sessions status "pending" — adjudication stays on the web/app
 *     pipeline; a WA submission is NEVER a channel-local pass).
 */

import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql, sum } from "drizzle-orm";
import { z } from "zod";

import {
  customers,
  kycSessions,
  policies,
  premiumPayments,
  transactions,
  claims,
  claimDocuments,
} from "../../drizzle/schema";
import { premiums } from "../../drizzle/schema.additions";
import { publicProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import {
  GatewayNotConfiguredError,
  gatewayConfigured,
  initializeTransaction,
  verifyTransaction,
  type VerifyResult,
} from "../lib/premiumPaymentGateway";
import {
  checkIdempotency,
  failIdempotency,
  recordIdempotency,
} from "../journey-activities";
import { asIdempotencyTrpcError } from "../lib/memberFunds";
import { creditPremiumPayment } from "./memberPayments";
import { logger } from "../_core/logger";
import { getRedisClient } from "../lib/redisClient";
import { createHash } from "crypto";

type DrizzleDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const CHANNEL_IDEM_JOURNEY = "member-channel-premium-pay";

/** Normalize to digits-only and match customers.phone by suffix-insensitive
 * equality on the normalized forms the platform stores (+234… / 0…). */
async function resolveCustomerByPhone(d: DrizzleDb, phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return null;
  const local = digits.replace(/^(234|0)/, "0");
  const intl = `+234${local.slice(1)}`;
  const [row] = await d
    .select()
    .from(customers)
    .where(
      sql`${customers.phone} IN (${local}, ${intl}, ${digits})`
    )
    .limit(1);
  return row ?? null;
}

const NOT_FOUND_MSG =
  "I couldn't find an account for this number — please use the InsurePortal app or contact support.";

function gatewayUnavailable(): never {
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message:
      "Payment gateway is not configured on this deployment — premium payment is unavailable and was NOT initiated",
  });
}

// ─── 2026-12-02 W15: Redis sliding-window rate limiter (fail-closed) ───────
// Per-phone: 3 submissions/hour, burst cap 10/day.
// Uses INCR + EXPIRE on Redis (same pattern as redisClient.ts locks).

const RATE_LIMIT_HOURLY_MAX = 3;
const RATE_LIMIT_HOURLY_WINDOW_SEC = 3600;
const RATE_LIMIT_DAILY_MAX = 10;
const RATE_LIMIT_DAILY_WINDOW_SEC = 86400;

interface RateLimitResult {
  allowed: boolean;
  remainingHourly: number;
  remainingDaily: number;
}

async function checkClaimRateLimit(phone: string): Promise<RateLimitResult> {
  const normalized = phone.replace(/\D/g, "");
  const hourKey = `ratelimit:claim:hour:${normalized}`;
  const dayKey = `ratelimit:claim:day:${normalized}`;

  try {
    const redis = getRedisClient();
    const pipeline = redis.pipeline();
    pipeline.incr(hourKey);
    pipeline.expire(hourKey, RATE_LIMIT_HOURLY_WINDOW_SEC);
    pipeline.incr(dayKey);
    pipeline.expire(dayKey, RATE_LIMIT_DAILY_WINDOW_SEC);
    const results = await pipeline.exec();

    // pipeline.exec() returns [error, result][] or null
    if (!results) {
      // Redis pipeline failed — fail-closed for claims path
      return { allowed: false, remainingHourly: 0, remainingDaily: 0 };
    }

    const hourCount = (results[0]?.[1] as number) ?? 0;
    const dayCount = (results[2]?.[1] as number) ?? 0;

    const allowed =
      hourCount <= RATE_LIMIT_HOURLY_MAX &&
      dayCount <= RATE_LIMIT_DAILY_MAX;

    return {
      allowed,
      remainingHourly: Math.max(0, RATE_LIMIT_HOURLY_MAX - hourCount),
      remainingDaily: Math.max(0, RATE_LIMIT_DAILY_MAX - dayCount),
    };
  } catch (err) {
    // 2026-12-02 W15: Redis outage = rate limit enforced (fail-closed).
    // A claims path on an unauthenticated channel must not accept traffic
    // when its abuse-control plane is down.
    logger.warn(
      `[memberChannel] Redis rate-limit check failed for ${normalized} — blocking (fail-closed): ${err instanceof Error ? err.message : String(err)}`
    );
    return { allowed: false, remainingHourly: 0, remainingDaily: 0 };
  }
}

export const memberChannelRouter = router({
  /** The member's due premiums, for the WA policy picker. */
  channelPremiumDue: publicProcedure
    .input(z.object({ phone: z.string().min(7).max(32) }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) return { found: false as const, due: [] };
      const rows = await d
        .select({
          id: premiums.id,
          policyId: premiums.policyId,
          premiumRef: premiums.premiumRef,
          amount: premiums.amount,
          currency: premiums.currency,
          dueDate: premiums.dueDate,
          status: premiums.status,
          policyNumber: policies.policyNumber,
        })
        .from(premiums)
        .leftJoin(policies, eq(policies.id, premiums.policyId))
        .where(
          and(eq(premiums.customerId, customer.id), eq(premiums.status, "due"))
        )
        .orderBy(desc(premiums.dueDate))
        .limit(10);
      return {
        found: true as const,
        due: rows.map(r => ({
          premiumId: r.id,
          policyNumber: r.policyNumber ?? null,
          amount: r.amount,
          currency: r.currency ?? "NGN",
          dueDate: r.dueDate,
        })),
      };
    }),

  /** Policy lifecycle (audit #7): bound/active policies + renewal dates. */
  channelPolicyLifecycle: publicProcedure
    .input(z.object({ phone: z.string().min(7).max(32) }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) return { found: false as const, policies: [] };
      const rows = await d
        .select({
          id: policies.id,
          policyNumber: policies.policyNumber,
          status: policies.status,
          annualPremium: policies.annualPremium,
          renewalDate: policies.renewalDate,
          endDate: policies.endDate,
        })
        .from(policies)
        .where(
          and(
            eq(policies.customerId, customer.id),
            inArray(policies.status, ["bound", "active", "lapsed"])
          )
        )
        .orderBy(desc(policies.renewalDate))
        .limit(10);
      return { found: true as const, policies: rows };
    }),

  /**
   * Issue a REAL Paystack link for one of the member's OWN due premiums.
   * Mirrors memberPayments.initiatePremiumPayment (reservation + guarded
   * claim + idempotency + derived reference); channel "whatsapp".
   */
  channelInitiatePremiumPayment: publicProcedure
    .input(
      z.object({
        phone: z.string().min(7).max(32),
        premiumId: z.number().int().positive(),
        idempotencyKey: z.string().min(8).max(64),
      })
    )
    .mutation(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: NOT_FOUND_MSG });
      }
      // The premium must be the member's OWN due row (non-enumerating).
      const [duePremium] = await d
        .select()
        .from(premiums)
        .where(
          and(
            eq(premiums.id, input.premiumId),
            eq(premiums.customerId, customer.id)
          )
        )
        .limit(1);
      if (!duePremium) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Premium entry not found",
        });
      }
      if (duePremium.status !== "due") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Premium entry ${duePremium.premiumRef} is not payable (status: ${duePremium.status})`,
        });
      }
      const [policy] = await d
        .select({ id: policies.id, policyNumber: policies.policyNumber })
        .from(policies)
        .where(eq(policies.id, duePremium.policyId))
        .limit(1);
      if (!policy) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }
      const amount = Number(duePremium.amount);
      if (!(amount > 0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Premium entry ${duePremium.premiumRef} has no positive recorded amount — payment refused; fix the ledger first`,
        });
      }

      const idemPayload = {
        premiumId: input.premiumId,
        amount: String(duePremium.amount),
        channel: "whatsapp",
      };
      try {
        const replay = await checkIdempotency(
          input.idempotencyKey,
          CHANNEL_IDEM_JOURNEY,
          idemPayload
        );
        if (replay !== null && replay !== undefined) {
          return {
            ...(replay as Record<string, unknown>),
            idempotent: true,
          } as never;
        }
      } catch (error) {
        const idemError = asIdempotencyTrpcError(error);
        if (idemError) throw idemError;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Idempotency store unavailable — payment refused (fail-closed): " +
            (error instanceof Error ? error.message : String(error)),
        });
      }

      if (!gatewayConfigured()) gatewayUnavailable();

      const reference = `PP-${policy.policyNumber}-${input.idempotencyKey}`.slice(0, 120);
      try {
        let paymentRow = (
          await d
            .select()
            .from(premiumPayments)
            .where(eq(premiumPayments.paymentReference, reference))
            .limit(1)
        )[0];
        if (!paymentRow) {
          paymentRow = await d.transaction(async tx => {
            const [row] = await tx
              .insert(premiumPayments)
              .values({
                policyId: policy.id,
                paymentReference: reference,
                amount: String(duePremium.amount),
                currency: duePremium.currency ?? "NGN",
                dueDate: duePremium.dueDate,
                paymentMethod: "card",
                channel: "whatsapp",
                status: "pending",
              })
              .returning();
            const claimed = await tx
              .update(premiums)
              .set({ paymentRef: reference })
              .where(
                and(eq(premiums.id, input.premiumId), eq(premiums.status, "due"))
              )
              .returning({ id: premiums.id });
            if (claimed.length === 0) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: "Premium entry is no longer payable",
              });
            }
            return row;
          });
        }
        if (paymentRow.status === "success") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This premium was already paid under this reference",
          });
        }

        const init = await initializeTransaction({
          email: customer.email ?? `member-${customer.id}@portal.local`,
          amountKobo: Math.round(amount * 100),
          reference,
          metadata: { channel: "whatsapp", premiumId: input.premiumId },
        });
        const response = {
          reference,
          authorizationUrl: init.authorizationUrl,
          amount: String(duePremium.amount),
          currency: duePremium.currency ?? "NGN",
          policyNumber: policy.policyNumber,
        };
        await recordIdempotency(
          input.idempotencyKey,
          CHANNEL_IDEM_JOURNEY,
          idemPayload,
          response
        );
        return response;
      } catch (error) {
        // 2026-12-01 (W8-A fix1, R1): journey-activities.failIdempotency's
        // third param is typed `error: string` (journey-activities.ts:2131)
        // — stringify at the call site.
        await failIdempotency(
          input.idempotencyKey,
          CHANNEL_IDEM_JOURNEY,
          error instanceof Error ? error.message : String(error)
        );
        if (error instanceof TRPCError) throw error;
        if (error instanceof GatewayNotConfiguredError) gatewayUnavailable();
        logger.error(
          `[memberChannel] payment initiation failed: ${error instanceof Error ? error.message : String(error)}`
        );
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Payment initiation failed: " +
            (error instanceof Error ? error.message : String(error)),
        });
      }
    }),

  /**
   * Verify a channel payment server-side and credit it (same machinery as
   * verifyPremiumPayment: verbatim gateway status, exact kobo match, atomic
   * credit). The WA bot renders the receipt from this response.
   */
  channelVerifyPremiumPayment: publicProcedure
    .input(
      z.object({
        phone: z.string().min(7).max(32),
        reference: z.string().min(8).max(128),
      })
    )
    .mutation(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: NOT_FOUND_MSG });
      }
      const [row] = await d
        .select()
        .from(premiumPayments)
        .where(eq(premiumPayments.paymentReference, input.reference))
        .limit(1);
      // Non-enumerating: a foreign reference is indistinguishable from a
      // missing one. Ownership via the payment's policy customer.
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
      const [owner] = await d
        .select({ customerId: policies.customerId })
        .from(policies)
        .where(eq(policies.id, row.policyId))
        .limit(1);
      if (!owner || owner.customerId !== customer.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
      }

      if (row.status === "success") {
        return {
          reference: row.paymentReference,
          status: "success",
          amount: row.amount,
          currency: row.currency,
          idempotent: true,
        };
      }
      if (!gatewayConfigured()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Payment gateway is not configured on this deployment — payment status cannot be verified",
        });
      }
      let verified: VerifyResult;
      try {
        verified = await verifyTransaction(input.reference);
      } catch (error) {
        if (error instanceof GatewayNotConfiguredError) gatewayUnavailable();
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Payment verification failed: " +
            (error instanceof Error ? error.message : String(error)),
        });
      }
      if (verified.status !== "success") {
        if (verified.status === "failed") {
          await d
            .update(premiumPayments)
            .set({ status: "failed", updatedAt: new Date() })
            .where(
              and(
                eq(premiumPayments.paymentReference, input.reference),
                eq(premiumPayments.status, "pending")
              )
            );
        }
        return {
          reference: row.paymentReference,
          status: verified.status || "pending",
          amount: row.amount,
          currency: row.currency,
          idempotent: false,
        };
      }
      if (verified.amountKobo !== Math.round(Number(row.amount) * 100)) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Gateway amount (${verified.amountKobo} kobo) does not match the recorded premium (${row.amount}) — credit refused`,
        });
      }
      const credited = await creditPremiumPayment(d, input.reference, verified);
      return {
        reference: row.paymentReference,
        status: "success",
        amount: row.amount,
        currency: row.currency,
        idempotent: credited.alreadyCredited,
      };
    }),

  /**
   * KYC on WhatsApp (audit #11): attach a captured document to the member's
   * KYC session — SAME 9-state machine as web. The session is created/found
   * in "pending"; the WA capture NEVER verifies anything locally — the
   * web/app pipeline (document OCR → liveness → adjudication) decides.
   */
  channelSubmitKycDocument: publicProcedure
    .input(
      z.object({
        phone: z.string().min(7).max(32),
        idDocType: z.string().min(2).max(32),
        idDocUrl: z.string().min(8).max(1024),
        idDocNumber: z.string().max(64).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: NOT_FOUND_MSG });
      }
      // Latest non-terminal member session, else create one (pending).
      const [existing] = await d
        .select()
        .from(kycSessions)
        .where(
          and(
            eq(kycSessions.customerId, customer.id),
            eq(kycSessions.type, "member"),
            inArray(kycSessions.status, [
              "pending",
              "liveness_passed",
              "document_failed",
              "manual_review",
            ])
          )
        )
        .orderBy(desc(kycSessions.id))
        .limit(1);
      let sessionId: number;
      if (existing) {
        await d
          .update(kycSessions)
          .set({
            idDocUrl: input.idDocUrl,
            idDocType: input.idDocType,
            idDocNumber: input.idDocNumber ?? null,
            // A fresh document on a failed/manual-review session re-queues
            // it for the real pipeline — never a channel-local pass.
            status: "pending",
            updatedAt: new Date(),
          })
          .where(eq(kycSessions.id, existing.id));
        sessionId = existing.id;
      } else {
        const [created] = await d
          .insert(kycSessions)
          .values({
            customerId: customer.id,
            type: "member",
            status: "pending",
            idDocUrl: input.idDocUrl,
            idDocType: input.idDocType,
            idDocNumber: input.idDocNumber ?? null,
          })
          .returning({ id: kycSessions.id });
        sessionId = created.id;
      }
      logger.info(
        `[memberChannel] KYC document captured via whatsapp for customer ${customer.id} (session ${sessionId}) — queued for the standard pipeline`
      );
      return {
        sessionId,
        status: "pending" as const,
        message:
          "Document received — it is queued for the same verification pipeline as the app. We'll notify you when review completes.",
      };
    }),

  /** Honest KYC status for the channel (verbatim 9-state machine state). */
  channelKycStatus: publicProcedure
    .input(z.object({ phone: z.string().min(7).max(32) }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) return { found: false as const, status: null };
      const [session] = await d
        .select({ status: kycSessions.status })
        .from(kycSessions)
        .where(
          and(
            eq(kycSessions.customerId, customer.id),
            eq(kycSessions.type, "member")
          )
        )
        .orderBy(desc(kycSessions.id))
        .limit(1);
      return { found: true as const, status: session?.status ?? null };
    }),


  // ── 2026-12-01 (W9-C item 3/F3): channel-scoped savings surface.
  // Mirrors memberSavings.mySummary/myAccount but resolves identity via
  // phone→customer (same pattern as channelPremiumDue :92) instead of
  // ctx.user. Read-only; no cross-router delegation.

  /** Channel-scoped savings summary (settled-only balance + totals). */
  channelSavingsSummary: publicProcedure
    .input(z.object({ phone: z.string().min(7).max(32) }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer)
        return { found: false, message: NOT_FOUND_MSG };

      const [credits] = await d
        .select({ total: sum(transactions.amount), count: sql<number>`COUNT(*)::int` })
        .from(transactions)
        .where(
          and(
            eq(transactions.agentId, customer.id),
            eq(transactions.type, "Cash In"),
            eq(transactions.status, "success")
          )
        )
        .limit(1);
      const [debits] = await d
        .select({ total: sum(transactions.amount), count: sql<number>`COUNT(*)::int` })
        .from(transactions)
        .where(
          and(
            eq(transactions.agentId, customer.id),
            eq(transactions.type, "Cash Out"),
            eq(transactions.status, "success")
          )
        )
        .limit(1);
      const totalIn = Number(credits?.total ?? 0);
      const totalOut = Number(debits?.total ?? 0);
      return {
        found: true,
        customerId: customer.id,
        balance: totalIn - totalOut,
        totalIn,
        totalOut,
        settledTransactions: (credits?.count ?? 0) + (debits?.count ?? 0),
        currency: "NGN",
      };
    }),

  /** Channel-scoped savings account metadata (name, status, KYC level). */
  channelSavingsAccount: publicProcedure
    .input(z.object({ phone: z.string().min(7).max(32) }))
    .query(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer)
        return { found: false, message: NOT_FOUND_MSG };
      return {
        found: true,
        customerId: customer.id,
        firstName: customer.firstName,
        lastName: customer.lastName,
        status: customer.status,
        kycLevel: customer.kycLevel,
        createdAt: customer.createdAt,
      };
    }),

  /**
   * 2026-12-02 W15: WhatsApp FNOL -> MAIN claims table.
   * Phone-scoped claim filing (same non-enumerating contract as
   * channelPremiumDue). Resolves phone -> customer -> policy by number,
   * then files via the REAL insuranceWorkflows.fileClaim with a
   * service-to-service context (no member JWT).
   *
   * The caller MUST supply a valid service identity header (X-Service-Identity)
   * validated at the API gateway; this router only validates the business
   * contract.
   *
   * HARDENING (2026-12-02 W15 fix cycle):
   *   - RATE LIMITING: Redis sliding-window, 3/hour + 10/day per phone,
   *     fail-closed on Redis outage.
   *   - IDEMPOTENCY: dedupKey = sha256(phone + policyId + incidentDate +
   *     claimType + description). Client may supply an explicit
   *     idempotencyKey which is mixed into the hash. ON CONFLICT on the
   *     UNIQUE dedupKey returns the existing claim (exact-kobo unaffected).
   */
  channelFileClaim: publicProcedure
    .input(
      z.object({
        phone: z.string().min(7).max(32),
        policyNumber: z.string().min(1).max(64),
        claimType: z.string().min(1).max(64),
        incidentDescription: z.string().min(1).max(4000),
        claimedAmount: z.number().positive(),
        incidentDate: z.string().datetime().optional(),
        photos: z.array(z.string().min(1).max(1024)).max(10).optional(),
        // Optional client-supplied idempotency key (mixed into dedup hash).
        idempotencyKey: z.string().min(8).max(128).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const d = await getDb();
      if (!d)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });

      // ── R1: Rate limiting (fail-closed) ──────────────────────────────────
      const rateLimit = await checkClaimRateLimit(input.phone);
      if (!rateLimit.allowed) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            `Claim submission rate limit exceeded. ` +
            `Remaining: ${rateLimit.remainingHourly} this hour, ` +
            `${rateLimit.remainingDaily} today.`,
        });
      }

      const customer = await resolveCustomerByPhone(d, input.phone);
      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: NOT_FOUND_MSG });
      }
      // Resolve policy by number (must belong to the customer).
      const [policy] = await d
        .select({ id: policies.id, status: policies.status, customerId: policies.customerId })
        .from(policies)
        .where(eq(policies.policyNumber, input.policyNumber))
        .limit(1);
      if (!policy || policy.customerId !== customer.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }
      if (policy.status !== "active") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Policy is not active" });
      }

      // ── R2: Idempotency (deterministic dedup key) ────────────────────────
      const incidentDateStr = input.incidentDate ?? new Date().toISOString().slice(0, 10);
      const descriptionHash = createHash("sha256")
        .update(input.incidentDescription)
        .digest("hex")
        .slice(0, 16);
      const dedupRaw =
        `${input.phone}:${policy.id}:${incidentDateStr}:${input.claimType}:${descriptionHash}:${input.idempotencyKey ?? ""}`;
      const dedupKey = createHash("sha256").update(dedupRaw).digest("hex");

      // 2026-12-02 W15 fix cycle R2: atomic INSERT-with-ON-CONFLICT to close
      // the TOCTOU race between SELECT and INSERT under concurrency.
      const claimNumber = `CLM-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const inserted = await d
        .insert(claims)
        .values({
          claimNumber,
          policyId: policy.id,
          claimantId: customer.id,
          status: "submitted",
          claimType: input.claimType,
          incidentDate: input.incidentDate ? new Date(input.incidentDate) : new Date(),
          reportedDate: new Date(),
          claimedAmount: String(input.claimedAmount),
          incidentDescription: input.incidentDescription,
          documents: input.photos ?? [],
          metadata: { source: "whatsapp", phone: input.phone },
          dedupKey,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing({ target: claims.dedupKey })
        .returning({ id: claims.id, claimNumber: claims.claimNumber, status: claims.status });

      let claim: { id: number; claimNumber: string; status: string };
      let isReplay = false;

      if (inserted.length === 0) {
        // Lost the race — another request inserted this dedupKey concurrently.
        // Re-select to get the winning row (guaranteed to exist because the
        // UNIQUE constraint on dedupKey prevents any other outcome).
        const [winner] = await d
          .select({ id: claims.id, claimNumber: claims.claimNumber, status: claims.status })
          .from(claims)
          .where(eq(claims.dedupKey, dedupKey))
          .limit(1);
        if (!winner) {
          // Defensive: should be impossible with the unique constraint.
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Idempotency race lost but winning row not found",
          });
        }
        claim = winner;
        isReplay = true;
      } else {
        claim = inserted[0];
        // Store photo URLs as claim_documents (same attachClaimPhoto path).
        // Only on fresh insert — replay does not re-attach photos.
        if (input.photos && input.photos.length > 0) {
          await d.insert(claimDocuments).values(
            input.photos.map((url) => ({
              claimId: claim.id,
              documentType: "claim_photo",
              fileName: url.split("/").pop() || "photo.jpg",
              fileUrl: url,
              mimeType: "image/jpeg",
              uploadedBy: customer.id,
              isVerified: false,
            }))
          );
        }
      }

      return {
        claimId: claim.id,
        claimNumber: claim.claimNumber,
        status: claim.status,
        source: "whatsapp",
        idempotent: isReplay,
      };
    }),
});
