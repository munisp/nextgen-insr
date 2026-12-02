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
 *   - Ledger: a TigerBeetle double-entry leg (deterministic ref = autopayTbRef)
 *     posts BEFORE any credit; a sidecar outage defers the debit and the retry
 *     pass resumes the ledger leg ONLY — the member is NEVER re-charged (W13).
 *   - Credit path: calls creditPremiumPayment DIRECT (same core as member-initiated
 *     verify flow) — NEVER delegates into financialProcedure (B3 trap).
 *   - NEVER auto-lapse: a failed final retry leaves the premium as "due" for the
 *     existing billingLifecycle machinery to handle.
 *   - Pre-debit notification 72h before dueDate via existing notifications table.
 */
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";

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
import { tbCreateTransfer, TBLedgerUnavailableError } from "../tbClient";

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
  } catch (e) {
    // 2026-12-02 W13-leg: was a silent catch — a failed claim is NOT the same
    // as "another process claimed it" and must be diagnosable (CI cycle 6:
    // sweep examined >=1 premium but inserted zero debit rows).
    logger.error(`[AutopaySweep] claimDebitRow insert failed for premium ${opts.premiumId}: ${String(e)} | cause: ${String((e as { cause?: unknown })?.cause)}`);
    return null;
  }
}

/**
 * Attempt to charge a single premium via the active mandate.
 * Returns "succeeded" | "failed" | "deferred" (debit row updated).
 *
 * Order of operations (W13 2026-12-02, lead takeover — restores the round-1
 * verified TigerBeetle contract the deleted coder removed):
 *   1. Gateway charge (chargeAuthorization).
 *   2. Kobo-exact amount match.
 *   3. TigerBeetle double-entry leg BEFORE any credit. Fail-closed:
 *      TBLedgerUnavailableError → "deferred" with the gateway reference
 *      preserved — the retry pass resumes ONLY the ledger/credit legs and
 *      never re-charges the card.
 *   4. premium_payments row + creditPremiumPayment (same core as the
 *      member-initiated verify flow).
 * A failure at step 4 (after money has moved) is ALSO "deferred", never
 * "failed" — re-charging a card that was already charged is a double
 * charge, so such rows go through the no-recharge resume path too.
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
): Promise<"succeeded" | "failed" | "deferred"> {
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
    return "failed";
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
    return "failed";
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
    return "failed";
  }

  // W13 (2026-12-02, lead takeover): post the TigerBeetle double-entry leg
  // BEFORE crediting the premium. The deterministic ref (autopayTbRef) plus
  // the durable ref-registry dedup in tbClient makes same-ref replays safe.
  // TBLedgerUnavailableError → fail-closed "deferred": the member's card was
  // already charged, so the gateway reference is preserved on the debit row
  // and the retry pass resumes ONLY this ledger leg (never a second charge).
  let tbTransferId: string;
  try {
    const tbRes = await tbCreateTransfer({
      debitAccountId: `customer-premium-${opts.policyId}`,
      creditAccountId: "premium-pool",
      amount: opts.amountKobo,
      ledger: 1000,
      code: 100,
      ref: autopayTbRef(opts.premiumId, opts.dueDate),
      txType: "autopay_premium",
    });
    tbTransferId = tbRes.id;
  } catch (error) {
    if (error instanceof TBLedgerUnavailableError) {
      await db
        .update(autopayDebits)
        .set({
          status: "deferred",
          failureCode: "ledger_unavailable",
          failureMessage: error.message,
          gatewayReference: opts.reference, // preserved for the resume path
          nextRetryAt: new Date(Date.now() + 60 * 60 * 1000),
          updatedAt: new Date(),
        })
        .where(eq(autopayDebits.id, opts.debitId));
      return "deferred";
    }
    throw error;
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
    // Money already moved (gateway charge + TigerBeetle leg committed).
    // Marking this "failed" would let the retry pass RE-CHARGE the member's
    // card — a double charge. Defer instead; the resume path re-runs only
    // the idempotent credit core. (W13 2026-12-02, lead takeover)
    await db
      .update(autopayDebits)
      .set({
        status: "deferred",
        failureMessage: `Credit failed after gateway success: ${msg}`,
        failureCode: "credit_failed",
        gatewayReference: opts.reference, // preserved for the resume path
        nextRetryAt: new Date(Date.now() + 60 * 60 * 1000),
        updatedAt: new Date(),
      })
      .where(eq(autopayDebits.id, opts.debitId));
    return "deferred";
  }

  await db
    .update(autopayDebits)
    .set({
      status: "succeeded",
      gatewayReference: opts.reference,
      tbTransferId,
      updatedAt: new Date(),
    })
    .where(eq(autopayDebits.id, opts.debitId));

  return "succeeded";
}

/**
 * W13 (2026-12-02, lead takeover): resume a DEFERRED debit. The member's
 * card was ALREADY charged in a prior attempt (the gateway reference is
 * preserved on the row), so this path NEVER calls the gateway again. It
 * only:
 *   1. Re-posts the TigerBeetle leg with the SAME deterministic ref — the
 *      durable ref-registry dedup in tbClient makes this a safe idempotent
 *      replay (same ref + same payload → original response returned).
 *   2. Ensures the premium_payments row exists (paymentReference is UNIQUE
 *      → ON CONFLICT DO NOTHING).
 *   3. Re-invokes creditPremiumPayment (idempotent — alreadyCredited=true
 *      on replays).
 * Returns "succeeded", or "deferred" again if the ledger is still down
 * (next retry pushed +1h).
 */
async function resumeDeferredDebit(
  db: DrizzleDb,
  opts: {
    debitId: number;
    premiumId: number;
    policyId: number;
    amountKobo: number;
    amount: number;
    currency: string;
    dueDate: Date;
    gatewayReference: string;
  }
): Promise<"succeeded" | "deferred"> {
  let tbTransferId: string;
  try {
    const tbRes = await tbCreateTransfer({
      debitAccountId: `customer-premium-${opts.policyId}`,
      creditAccountId: "premium-pool",
      amount: opts.amountKobo,
      ledger: 1000,
      code: 100,
      ref: autopayTbRef(opts.premiumId, opts.dueDate),
      txType: "autopay_premium",
    });
    tbTransferId = tbRes.id;
  } catch (error) {
    if (error instanceof TBLedgerUnavailableError) {
      await db
        .update(autopayDebits)
        .set({
          status: "deferred",
          failureCode: "ledger_unavailable",
          failureMessage: error.message,
          nextRetryAt: new Date(Date.now() + 60 * 60 * 1000),
          updatedAt: new Date(),
        })
        .where(eq(autopayDebits.id, opts.debitId));
      return "deferred";
    }
    throw error;
  }

  // paymentReference is UNIQUE (schema.ts) — a replay is a safe no-op.
  await db
    .insert(premiumPayments)
    .values({
      policyId: opts.policyId,
      paymentReference: opts.gatewayReference,
      amount: String(opts.amount),
      currency: opts.currency,
      dueDate: opts.dueDate,
      paymentMethod: "card",
      channel: "autopay",
      status: "pending",
    })
    .onConflictDoNothing({ target: premiumPayments.paymentReference });

  await db
    .update(premiums)
    .set({ paymentRef: opts.gatewayReference })
    .where(and(eq(premiums.id, opts.premiumId), eq(premiums.status, "due")));

  // Idempotent credit core — returns { alreadyCredited: true } on replays.
  await creditPremiumPayment(db, opts.gatewayReference, { channel: "autopay" });

  await db
    .update(autopayDebits)
    .set({ status: "succeeded", tbTransferId, updatedAt: new Date() })
    .where(eq(autopayDebits.id, opts.debitId));

  return "succeeded";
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
  // 2026-12-02 W13-leg: visibility — which premiums the sweep considers due.
  logger.info(`[AutopaySweep] sweepables: ${sweepables.length} premiums [${sweepables.map(x => x.premiumId).join(",")}]`);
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

      const outcome = await attemptCharge(db, {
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

      if (outcome === "succeeded") {
        charged++;
      } else if (outcome === "deferred") {
        // Card charged; ledger/credit leg deferred — the retry pass resumes
        // WITHOUT re-charging. No failure notification, no retry schedule
        // here (attemptCharge already set nextRetryAt +1h).
        logger.warn(
          `[AutopaySweep] Debit ${claimed.id} for premium ${s.premiumId} deferred — ledger leg resumes on retry pass`
        );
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
      status: autopayDebits.status,
      gatewayReference: autopayDebits.gatewayReference,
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
        // W13: "deferred" rows (card already charged) resume via the
        // no-recharge path below — they must NEVER go through attemptCharge.
        inArray(autopayDebits.status, ["failed", "deferred"]),
        lte(autopayDebits.nextRetryAt, now)
      )
    )
    .limit(500);

  for (const r of retryRows) {
    retried++;

    try {
      // ── DEFERRED resume path (W13 2026-12-02, lead takeover) ──────────
      // The member's card was ALREADY charged in a prior attempt; re-running
      // attemptCharge with a new reference would DOUBLE-CHARGE the member.
      // Resume the TigerBeetle/credit legs only, via the stored reference.
      if (r.status === "deferred") {
        if (!r.gatewayReference) {
          errors++;
          logger.error(
            `[AutopayRetry] Deferred debit ${r.debitId} has no gatewayReference — cannot resume safely`
          );
          continue;
        }
        const outcome = await resumeDeferredDebit(db, {
          debitId: r.debitId,
          premiumId: r.premiumId,
          policyId: r.policyId,
          amountKobo: r.amountKobo,
          amount: Number(r.amount),
          currency: r.currency ?? "NGN",
          dueDate: r.dueDate,
          gatewayReference: r.gatewayReference,
        });
        if (outcome === "succeeded") charged++;
        // Still deferred → nextRetryAt already pushed +1h; no notification.
        continue;
      }

      const nextAttempt = (r.attemptNo ?? 1) + 1;
      const reference = `AUTOPAY-RETRY-${r.premiumId}-${Date.now()}`;

      await db
        .update(autopayDebits)
        .set({
          attemptNo: nextAttempt,
          gatewayReference: reference,
          updatedAt: new Date(),
        })
        .where(eq(autopayDebits.id, r.debitId));

      const outcome = await attemptCharge(db, {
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

      if (outcome === "succeeded") {
        charged++;
      } else if (outcome === "deferred") {
        // Ledger/credit deferred mid-retry — attemptCharge already pushed
        // nextRetryAt +1h; the no-recharge resume path picks it up next pass.
        logger.warn(
          `[AutopayRetry] Debit ${r.debitId} deferred after successful gateway charge — resumes without re-charging`
        );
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

// ── W13: Redis cache-aside helpers for mandates ────────────────────────────
const MANDATE_CACHE_TTL = 60;
function mandateCacheKey(mandateId: number): string { return `autopay:mandate:${mandateId}`; }
function policyMandateCacheKey(policyId: number): string { return `autopay:policy:${policyId}:mandate`; }

export async function cacheMandate(mandate: Record<string, unknown> & { id: number; policyId: number }): Promise<void> {
  try {
    const { cacheSet } = await import("../redisClient");
    const json = JSON.stringify(mandate);
    await cacheSet(mandateCacheKey(mandate.id), json, MANDATE_CACHE_TTL);
    await cacheSet(policyMandateCacheKey(mandate.policyId), json, MANDATE_CACHE_TTL);
  } catch { /* non-critical */ }
}

export async function invalidateMandateCache(mandateId: number, policyId: number): Promise<void> {
  try {
    const { cacheDel } = await import("../redisClient");
    await cacheDel(mandateCacheKey(mandateId));
    await cacheDel(policyMandateCacheKey(policyId));
  } catch { /* non-critical */ }
}

export function autopayTbRef(premiumId: number, dueDate: Date): string {
  return `AUTOPAY-${premiumId}-${dueDate.toISOString().slice(0, 10)}`;
}
