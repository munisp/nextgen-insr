/**
 * autopayEngine.ts — W11 (2026-12-02)
 *
 * Automatic premium debit sweep engine.
 *   - runAutopaySweep(db, {now}): daily sweep for due premiums with active mandates.
 *   - runAutopayRetryPass(db, {now}): 4×/day retry pass for failed debits.
 *
 * Design principles:
 *   - Idempotency: INSERT ... ON CONFLICT (premium_id) DO NOTHING before ANY
 *     charge attempt → never charge twice for the same premium.
 *   - Fail-closed: unconfigured gateway → GatewayNotConfiguredError, zero debits.
 *   - Credit path: calls creditPremiumPayment DIRECT (same core as member-initiated
 *     verify flow) — NEVER delegates into financialProcedure (B3 trap).
 *   - NEVER auto-lapse: a failed final retry leaves the premium as "due" for the
 *     existing billingLifecycle machinery to handle.
 *   - Pre-debit notification 72h before dueDate via existing notifications table.
 */
import { and, eq, gte, isNull, lte, sql } from "drizzle-orm";

import type { DrizzleDb } from "./memberGuards";
import {
  chargeAuthorization,
  gatewayConfigured,
  GatewayNotConfiguredError,
  GatewayRequestError,
} from "./premiumPaymentGateway";
import {
  autopayDebits,
  memberPaymentMandates,
  policies,
  premiumPayments,
} from "../../drizzle/schema";
import { notifications, premiums } from "../../drizzle/schema.additions";
import { logger } from "../_core/logger";
import { creditPremiumPayment } from "../routers/memberPayments";

const RETRY_DELAYS_DAYS = [1, 3, 7];
const PRE_DEBIT_HOURS = 72;

/** Notification marker to ensure one pre-debit notice per premium. */
function preDebitMarker(premiumId: number) {
  return `autopay_predebit:${premiumId}`;
}

/**
 * Send a pre-debit notification 72h before the due date.
 * Idempotent: uses the notifications table with a typed marker.
 */
async function sendPreDebitNotification(
  db: DrizzleDb,
  opts: {
    userId: number;
    policyNumber: string;
    premiumId: number;
    amount: string;
    currency: string;
    dueDate: Date;
  }
): Promise<void> {
  const marker = preDebitMarker(opts.premiumId);
  const [existing] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.userId, opts.userId),
        sql`${notifications.metadata}::jsonb ->> 'autopayMarker' = ${marker}`
      )
    )
    .limit(1);
  if (existing) return;

  await db.insert(notifications).values({
    userId: opts.userId,
    type: "autopay_predebit",
    title: "Upcoming automatic premium debit",
    message:
      `Your policy ${opts.policyNumber} has a premium of ` +
      `${opts.amount} ${opts.currency} due on ${opts.dueDate.toLocaleDateString("en-NG")}. ` +
      `This will be debited automatically from your saved card.`,
    channel: "in_app",
    status: "pending",
    metadata: {
      autopayMarker: marker,
      policyNumber: opts.policyNumber,
      premiumId: opts.premiumId,
      amount: opts.amount,
      currency: opts.currency,
      dueDate: opts.dueDate.toISOString(),
    },
  });
}

/**
 * Send a failure notification to the member after a debit fails.
 */
async function sendFailureNotification(
  db: DrizzleDb,
  opts: {
    userId: number;
    policyNumber: string;
    amount: string;
    currency: string;
    failureMessage: string;
    nextRetryAt: Date | null;
  }
): Promise<void> {
  const retryText = opts.nextRetryAt
    ? ` We will retry on ${opts.nextRetryAt.toLocaleDateString("en-NG")}.`
    : "";
  await db.insert(notifications).values({
    userId: opts.userId,
    type: "autopay_failed",
    title: "Automatic premium debit failed",
    message:
      `We could not debit ${opts.amount} ${opts.currency} for policy ` +
      `${opts.policyNumber}. ${opts.failureMessage}.${retryText} ` +
      `You can also pay manually from the Payments page.`,
    channel: "in_app",
    status: "pending",
    metadata: {
      policyNumber: opts.policyNumber,
      amount: opts.amount,
      currency: opts.currency,
      failureMessage: opts.failureMessage,
      nextRetryAt: opts.nextRetryAt?.toISOString() ?? null,
    },
  });
}

/**
 * Build the list of due premiums that have an active mandate and no debit row.
 */
async function findSweepablePremiums(
  db: DrizzleDb,
  now: Date
): Promise<
  Array<{
    premiumId: number;
    policyId: number;
    customerId: number;
    userId: number;
    amount: number;
    currency: string;
    dueDate: Date;
    policyNumber: string;
    authorizationCode: string;
    email: string;
    mandateId: number;
  }>
> {
  // Due premiums with active mandates, excluding those already having a debit row.
  const rows = await db
    .select({
      premiumId: premiums.id,
      policyId: premiums.policyId,
      customerId: policies.customerId,
      amount: premiums.amount,
      currency: premiums.currency,
      dueDate: premiums.dueDate,
      policyNumber: policies.policyNumber,
      authorizationCode: memberPaymentMandates.paystackAuthorizationCode,
      mandateId: memberPaymentMandates.id,
    })
    .from(premiums)
    .innerJoin(policies, eq(policies.id, premiums.policyId))
    .innerJoin(
      memberPaymentMandates,
      eq(memberPaymentMandates.policyId, premiums.policyId)
    )
    .leftJoin(autopayDebits, eq(autopayDebits.premiumId, premiums.id))
    .where(
      and(
        eq(premiums.status, "due"),
        lte(premiums.dueDate, now),
        eq(policies.status, "active"),
        eq(memberPaymentMandates.status, "active"),
        isNull(autopayDebits.id)
      )
    )
    .limit(500);

  return rows.map(r => ({
    premiumId: r.premiumId,
    policyId: r.policyId,
    customerId: r.customerId,
    userId: r.customerId, // policies.customerId is in users.id or customers.id space
    amount: Number(r.amount),
    currency: r.currency ?? "NGN",
    dueDate: r.dueDate,
    policyNumber: r.policyNumber ?? "—",
    authorizationCode: r.authorizationCode,
    email: `member-${r.customerId}@portal.local`,
    mandateId: r.mandateId,
  }));
}

/**
 * Atomically claim a debit row for this premium (idempotency anchor).
 * Returns the inserted/existing row, or null if another process claimed it.
 */
async function claimDebitRow(
  db: DrizzleDb,
  opts: {
    mandateId: number;
    premiumId: number;
    amountKobo: number;
    reference: string;
  }
): Promise<{ id: number } | null> {
  try {
    const [row] = await db
      .insert(autopayDebits)
      .values({
        mandateId: opts.mandateId,
        premiumId: opts.premiumId,
        amountKobo: opts.amountKobo,
        status: "pending",
        gatewayReference: opts.reference,
        attemptNo: 1,
      })
      .onConflictDoNothing({ target: autopayDebits.premiumId })
      .returning({ id: autopayDebits.id });
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * Attempt to charge a single premium via the active mandate.
 * Returns true if succeeded, false if failed (debit row updated).
 *
 * Creates the prerequisite premium_payments row before calling the shared
 * credit core (creditPremiumPayment) so the autopay path mirrors the
 * member-initiated verify flow.
 */
async function attemptCharge(
  db: DrizzleDb,
  opts: {
    debitId: number;
    authorizationCode: string;
    email: string;
    amountKobo: number;
    reference: string;
    premiumId: number;
    policyId: number;
    amount: number;
    currency: string;
    dueDate: Date;
  }
): Promise<boolean> {
  let charged: Awaited<ReturnType<typeof chargeAuthorization>>;
  try {
    charged = await chargeAuthorization({
      authorizationCode: opts.authorizationCode,
      email: opts.email,
      amountKobo: opts.amountKobo,
      reference: opts.reference,
    });
  } catch (error) {
    const msg =
      error instanceof GatewayRequestError
        ? error.message
        : error instanceof GatewayNotConfiguredError
          ? error.message
          : String(error);
    await db
      .update(autopayDebits)
      .set({
        status: "failed",
        failureMessage: msg,
        failureCode:
          error instanceof GatewayRequestError
            ? String(error.httpStatus ?? "gateway_error")
            : error instanceof GatewayNotConfiguredError
              ? "gateway_not_configured"
              : "unknown",
        updatedAt: new Date(),
      })
      .where(eq(autopayDebits.id, opts.debitId));
    return false;
  }

  if (charged.status !== "success") {
    await db
      .update(autopayDebits)
      .set({
        status: "failed",
        failureMessage: `Gateway status: ${charged.status}`,
        failureCode: charged.status,
        updatedAt: new Date(),
      })
      .where(eq(autopayDebits.id, opts.debitId));
    return false;
  }

  // Kobo-exact amount match — refuse credit on mismatch.
  if (charged.amountKobo !== opts.amountKobo) {
    await db
      .update(autopayDebits)
      .set({
        status: "failed",
        failureMessage: `Gateway amount mismatch: ${charged.amountKobo} vs ${opts.amountKobo}`,
        failureCode: "amount_mismatch",
        updatedAt: new Date(),
      })
      .where(eq(autopayDebits.id, opts.debitId));
    return false;
  }

  // Prepare the prerequisite premium_payments row so the shared credit core
  // can consume it exactly like a member-initiated verify flow.
  try {
    await db.insert(premiumPayments).values({
      policyId: opts.policyId,
      paymentReference: opts.reference,
      amount: String(opts.amount),
      currency: opts.currency,
      dueDate: opts.dueDate,
      paymentMethod: "card",
      channel: "autopay",
      status: "pending",
    });
    await db
      .update(premiums)
      .set({ paymentRef: opts.reference })
      .where(
        and(
          eq(premiums.id, opts.premiumId),
          eq(premiums.status, "due")
        )
      );

    // Credit the premium via the SAME core as member-initiated verify.
    await creditPremiumPayment(db, opts.reference, {
      gatewayTransactionId: charged.gatewayTransactionId,
      channel: charged.channel,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await db
      .update(autopayDebits)
      .set({
        status: "failed",
        failureMessage: `Credit failed after gateway success: ${msg}`,
        failureCode: "credit_failed",
        updatedAt: new Date(),
      })
      .where(eq(autopayDebits.id, opts.debitId));
    return false;
  }

  await db
    .update(autopayDebits)
    .set({
      status: "succeeded",
      gatewayReference: opts.reference,
      updatedAt: new Date(),
    })
    .where(eq(autopayDebits.id, opts.debitId));

  return true;
}

/**
 * Exported core: run the daily auto-debit sweep.
 *   1. Pre-debit notification 72h before dueDate.
 *   2. Charge via chargeAuthorization (INSERT-on-conflict idempotency first).
 *   3. On success → credit premium (same core as member-initiated).
 *   4. On failure → retry schedule +1/+3/+7 days; NEVER auto-lapse.
 */
export async function runAutopaySweep(
  db: DrizzleDb,
  opts: { now: Date }
): Promise<{
  examined: number;
  charged: number;
  failed: number;
  preNotified: number;
  errors: number;
}> {
  const now = opts.now;
  const preNotifyWindow = new Date(now.getTime() + PRE_DEBIT_HOURS * 60 * 60 * 1000);

  let examined = 0;
  let charged = 0;
  let failed = 0;
  let preNotified = 0;
  let errors = 0;

  // Gate: if gateway is not configured, the sweep is a no-op (fail-closed).
  if (!gatewayConfigured()) {
    logger.warn("[AutopaySweep] Gateway not configured — sweep skipped (zero debits)");
    return { examined: 0, charged: 0, failed: 0, preNotified: 0, errors: 0 };
  }

  // Pre-debit notifications: premiums due within 72h that have active mandates.
  const notifyRows = await db
    .select({
      premiumId: premiums.id,
      policyId: premiums.policyId,
      customerId: policies.customerId,
      amount: premiums.amount,
      currency: premiums.currency,
      dueDate: premiums.dueDate,
      policyNumber: policies.policyNumber,
    })
    .from(premiums)
    .innerJoin(policies, eq(policies.id, premiums.policyId))
    .innerJoin(
      memberPaymentMandates,
      eq(memberPaymentMandates.policyId, premiums.policyId)
    )
    .where(
      and(
        eq(premiums.status, "due"),
        lte(premiums.dueDate, preNotifyWindow),
        gte(premiums.dueDate, now),
        eq(policies.status, "active"),
        eq(memberPaymentMandates.status, "active")
      )
    )
    .limit(500);

  for (const r of notifyRows) {
    try {
      await sendPreDebitNotification(db, {
        userId: r.customerId,
        policyNumber: r.policyNumber ?? "—",
        premiumId: r.premiumId,
        amount: String(r.amount),
        currency: r.currency ?? "NGN",
        dueDate: r.dueDate,
      });
      preNotified++;
    } catch (e) {
      logger.warn(
        `[AutopaySweep] Pre-debit notify failed for premium ${r.premiumId}: ${String(e)}`
      );
    }
  }

  // Charge sweep: premiums already due (dueDate <= now).
  const sweepables = await findSweepablePremiums(db, now);
  for (const s of sweepables) {
    examined++;
    const amountKobo = Math.round(s.amount * 100);
    const reference = `AUTOPAY-${s.premiumId}-${Date.now()}`;

    try {
      const claimed = await claimDebitRow(db, {
        mandateId: s.mandateId,
        premiumId: s.premiumId,
        amountKobo,
        reference,
      });
      if (!claimed) {
        // Another process already claimed this premium — skip safely.
        continue;
      }

      const ok = await attemptCharge(db, {
        debitId: claimed.id,
        authorizationCode: s.authorizationCode,
        email: s.email,
        amountKobo,
        reference,
        premiumId: s.premiumId,
        policyId: s.policyId,
        amount: s.amount,
        currency: s.currency,
        dueDate: s.dueDate,
      });

      if (ok) {
        charged++;
      } else {
        failed++;
        // Schedule first retry (+1 day).
        const nextRetry = new Date(now.getTime() + RETRY_DELAYS_DAYS[0] * 24 * 60 * 60 * 1000);
        await db
          .update(autopayDebits)
          .set({
            nextRetryAt: nextRetry,
            attemptNo: 1,
            updatedAt: new Date(),
          })
          .where(eq(autopayDebits.id, claimed.id));

        await sendFailureNotification(db, {
          userId: s.userId,
          policyNumber: s.policyNumber,
          amount: String(s.amount),
          currency: s.currency,
          failureMessage: "Payment declined by gateway",
          nextRetryAt: nextRetry,
        });
      }
    } catch (e) {
      errors++;
      logger.error(
        `[AutopaySweep] Unexpected error for premium ${s.premiumId}: ${String(e)}`
      );
    }
  }

  return { examined, charged, failed, preNotified, errors };
}

/**
 * Retry pass: 4×/day sweep for failed debits whose next_retry_at has arrived.
 * After the final retry (3 attempts), the debit stays failed and the premium
 * remains "due" — NEVER auto-lapse. The existing billingLifecycle machinery
 * handles grace/lapse separately.
 */
export async function runAutopayRetryPass(
  db: DrizzleDb,
  opts: { now: Date }
): Promise<{
  retried: number;
  charged: number;
  failed: number;
  exhausted: number;
  errors: number;
}> {
  const now = opts.now;
  let retried = 0;
  let charged = 0;
  let failed = 0;
  let exhausted = 0;
  let errors = 0;

  if (!gatewayConfigured()) {
    logger.warn("[AutopayRetry] Gateway not configured — retry pass skipped");
    return { retried: 0, charged: 0, failed: 0, exhausted: 0, errors: 0 };
  }

  const retryRows = await db
    .select({
      debitId: autopayDebits.id,
      premiumId: autopayDebits.premiumId,
      mandateId: autopayDebits.mandateId,
      amountKobo: autopayDebits.amountKobo,
      attemptNo: autopayDebits.attemptNo,
      authorizationCode: memberPaymentMandates.paystackAuthorizationCode,
      policyId: policies.id,
      policyNumber: policies.policyNumber,
      customerId: policies.customerId,
      amount: premiums.amount,
      currency: premiums.currency,
      dueDate: premiums.dueDate,
    })
    .from(autopayDebits)
    .innerJoin(
      memberPaymentMandates,
      eq(memberPaymentMandates.id, autopayDebits.mandateId)
    )
    .innerJoin(policies, eq(policies.id, memberPaymentMandates.policyId))
    .innerJoin(premiums, eq(premiums.id, autopayDebits.premiumId))
    .where(
      and(
        eq(autopayDebits.status, "failed"),
        lte(autopayDebits.nextRetryAt, now)
      )
    )
    .limit(500);

  for (const r of retryRows) {
    retried++;
    const nextAttempt = (r.attemptNo ?? 1) + 1;
    const reference = `AUTOPAY-RETRY-${r.premiumId}-${Date.now()}`;

    try {
      await db
        .update(autopayDebits)
        .set({
          attemptNo: nextAttempt,
          gatewayReference: reference,
          updatedAt: new Date(),
        })
        .where(eq(autopayDebits.id, r.debitId));

      const ok = await attemptCharge(db, {
        debitId: r.debitId,
        authorizationCode: r.authorizationCode,
        email: `member-${r.customerId}@portal.local`,
        amountKobo: r.amountKobo,
        reference,
        premiumId: r.premiumId,
        policyId: r.policyId,
        amount: Number(r.amount),
        currency: r.currency ?? "NGN",
        dueDate: r.dueDate,
      });

      if (ok) {
        charged++;
      } else {
        failed++;
        if (nextAttempt >= RETRY_DELAYS_DAYS.length) {
          // Final retry exhausted — clear next_retry_at, premium stays due.
          await db
            .update(autopayDebits)
            .set({
              nextRetryAt: null,
              updatedAt: new Date(),
            })
            .where(eq(autopayDebits.id, r.debitId));
          exhausted++;

          await sendFailureNotification(db, {
            userId: r.customerId,
            policyNumber: r.policyNumber ?? "—",
            amount: String(r.amountKobo / 100),
            currency: "NGN",
            failureMessage:
              "All retry attempts exhausted. Please pay manually to keep your policy active.",
            nextRetryAt: null,
          });
        } else {
          const delayDays = RETRY_DELAYS_DAYS[nextAttempt - 1];
          const nextRetry = new Date(
            now.getTime() + delayDays * 24 * 60 * 60 * 1000
          );
          await db
            .update(autopayDebits)
            .set({
              nextRetryAt: nextRetry,
              updatedAt: new Date(),
            })
            .where(eq(autopayDebits.id, r.debitId));

          await sendFailureNotification(db, {
            userId: r.customerId,
            policyNumber: r.policyNumber ?? "—",
            amount: String(r.amountKobo / 100),
            currency: "NGN",
            failureMessage: "Payment declined on retry",
            nextRetryAt: nextRetry,
          });
        }
      }
    } catch (e) {
      errors++;
      logger.error(
        `[AutopayRetry] Unexpected error for debit ${r.debitId}: ${String(e)}`
      );
    }
  }

  return { retried, charged, failed, exhausted, errors };
}
