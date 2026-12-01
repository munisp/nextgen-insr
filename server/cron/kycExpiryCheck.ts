// @ts-check
import { and, eq, inArray, isNotNull, lt, lte, gt } from "drizzle-orm";

import { customers, kycReminderLog, kycSessions, notifications } from "../../drizzle/schema";
import { logger } from "../_core/logger";
import { getDb, writeAuditLog } from "../db";

/**
 * Runs daily (06:00) — REAL KYC expiry sweep (2026-12-01, W7-A).
 *
 * BEFORE: this cron was a NO-OP — it logged "no KYC expiry column is
 * modeled… nothing to check" and returned, while kyc_sessions."expiresAt"
 * has existed all along (drizzle/schema.ts). Expired KYC never transitioned,
 * nobody was notified, and nothing triggered re-verification.
 *
 * NOW, per run:
 *  1. EXPIRE — every non-terminal session whose expiresAt has passed moves
 *     to the canonical "expired" status (server/lib/kycSessionStatus.ts).
 *     "verified → expired" immediately closes the KYC gates
 *     (customerOnboardingPipeline / agentOnboarding gate on "verified").
 *  2. NOTIFY — the affected member gets an in-app notification telling them
 *     to re-verify; agents (agentId-keyed sessions) are surfaced via audit
 *     (there is no users.id binding for agents in this schema).
 *  3. RE-VERIFICATION TRIGGER — a `kyc.expired` event is published to the
 *     `kyc-events` topic (same Fluvio channel as kyc.initiated/verified/
 *     failed in journey-activities.ts) so downstream consumers can start
 *     the re-verification flow. Fire-and-forget with a LOUD failure log —
 *     the durable status transition above is the system of record.
 *  4. REMIND — verified sessions expiring within 30/14/7/1 days get a
 *     reminder notification. 2026-12-01 (W7-C, T-W7A-2): same-day duplicate
 *     suppression is now ENFORCED by kyc_reminder_log (guarded INSERT claim)
 *     — previously a same-day re-run inside a threshold window re-notified.
 */

/** Statuses from which a session may expire (terminal ones are excluded). */
const EXPIRABLE_STATUSES = [
  "pending",
  "liveness_passed",
  "document_passed",
  "manual_review",
  "verified",
] as const;

const REMINDER_THRESHOLDS_DAYS = [30, 14, 7, 1] as const;

/** Resolve the users.id behind a customer-keyed session (memberIdentity
 *  binding: customers."keycloakSub" = String(users.id)). */
async function resolveUserIdForCustomer(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  customerId: number
): Promise<number | null> {
  const [row] = await db
    .select({ keycloakSub: customers.keycloakSub })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  const n = Number(row?.keycloakSub);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function notify(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  userId: number | null,
  type: string,
  title: string,
  message: string,
  metadata: Record<string, unknown>
): Promise<void> {
  if (userId == null) return; // agent-keyed sessions: audit trail only
  try {
    await db.insert(notifications).values({
      userId,
      type,
      title,
      message,
      channel: "in_app",
      status: "pending",
      metadata,
    });
  } catch (err) {
    logger.error(
      { err: (err as Error).message, userId, type },
      "[Cron] KYC expiry notification insert failed"
    );
  }
}

async function publishKycEvent(payload: Record<string, unknown>): Promise<void> {
  try {
    const { fluvioProduce } = await import("../fluvio");
    await fluvioProduce("kyc-events", {
      value: JSON.stringify({ ...payload, ts: Date.now() }),
    });
  } catch (err) {
    // Loud, not silent — the durable status transition already happened;
    // consumers must be able to observe the drop.
    logger.error(
      { err: (err as Error).message },
      "[Cron] kyc-events publish NOT DELIVERED (re-verification trigger dropped)"
    );
  }
}

export async function runKycExpiryCheck() {
  logger.info("[Cron] Running KYC expiry check");
  const db = await getDb();
  if (!db) {
    logger.warn("[Cron] No DB — skipping KYC expiry check");
    return { flagged: 0 };
  }

  try {
    const now = new Date();

    // ── 1. Expire overdue sessions ─────────────────────────────────────────
    const overdue = await db
      .select({
        id: kycSessions.id,
        customerId: kycSessions.customerId,
        agentId: kycSessions.agentId,
        status: kycSessions.status,
        expiresAt: kycSessions.expiresAt,
      })
      .from(kycSessions)
      .where(
        and(
          isNotNull(kycSessions.expiresAt),
          lt(kycSessions.expiresAt, now),
          inArray(kycSessions.status, [...EXPIRABLE_STATUSES])
        )
      )
      .limit(1000);

    let expired = 0;
    for (const session of overdue) {
      // Guarded transition: only flip if the status is still expirable (a
      // concurrent reviewer action is never clobbered).
      const [updated] = await db
        .update(kycSessions)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(kycSessions.id, session.id),
            inArray(kycSessions.status, [...EXPIRABLE_STATUSES])
          )
        )
        .returning({ id: kycSessions.id });
      if (!updated) continue;
      expired++;

      const userId =
        session.customerId != null
          ? await resolveUserIdForCustomer(db, session.customerId)
          : null;

      await writeAuditLog({
        agentId: session.agentId ?? 0,
        action: "kyc_session_expired",
        resource: "kyc_sessions",
        resourceId: String(session.id),
        status: "success",
        metadata: {
          agentCode: "system",
          previousStatus: session.status,
          customerId: session.customerId,
          expiresAt: session.expiresAt?.toISOString() ?? null,
        },
      });

      // 2. Notification → 3. re-verification trigger
      await notify(
        db,
        userId,
        "kyc_expired",
        "Your identity verification has expired",
        "Your KYC verification has expired. Please complete re-verification to keep your account in good standing.",
        { sessionId: session.id, expiresAt: session.expiresAt?.toISOString() }
      );
      await publishKycEvent({
        eventType: "kyc.expired",
        kycSessionId: session.id,
        customerId: session.customerId,
        agentId: session.agentId,
        previousStatus: session.status,
      });
    }

    // ── 4. Expiring-soon reminders (verified sessions only) ────────────────
    let flagged = 0;
    for (const days of REMINDER_THRESHOLDS_DAYS) {
      const windowStart = new Date(now.getTime() + (days - 1) * 86_400_000);
      const windowEnd = new Date(now.getTime() + days * 86_400_000);
      const expiring = await db
        .select({
          id: kycSessions.id,
          customerId: kycSessions.customerId,
          expiresAt: kycSessions.expiresAt,
        })
        .from(kycSessions)
        .where(
          and(
            isNotNull(kycSessions.expiresAt),
            gt(kycSessions.expiresAt, windowStart),
            lte(kycSessions.expiresAt, windowEnd),
            eq(kycSessions.status, "verified")
          )
        )
        .limit(1000);

      for (const session of expiring) {
        const userId =
          session.customerId != null
            ? await resolveUserIdForCustomer(db, session.customerId)
            : null;
        if (userId == null) continue;
        // 2026-12-01 (W7-C, T-W7A-2): same-day duplicate suppression — each
        // threshold reminder is sent AT MOST ONCE per session. The dedup
        // claim is a guarded INSERT on kyc_reminder_log (UNIQUE(session_id,
        // threshold_days), ON CONFLICT DO NOTHING): only the winning run
        // notifies, so same-day re-runs (or concurrent cron instances)
        // cannot double-notify.
        const [claim] = await db
          .insert(kycReminderLog)
          .values({ sessionId: session.id, thresholdDays: days })
          .onConflictDoNothing()
          .returning({ sessionId: kycReminderLog.sessionId });
        if (!claim) continue;
        flagged++;
        await notify(
          db,
          userId,
          "kyc_expiring",
          "Your identity verification expires soon",
          `Your KYC verification expires in ${days} day${days === 1 ? "" : "s"}. Please re-verify to avoid interruption.`,
          {
            sessionId: session.id,
            daysUntilExpiry: days,
            expiresAt: session.expiresAt?.toISOString(),
          }
        );
      }
    }

    logger.info(
      { expired, flagged, checked: overdue.length },
      "[Cron] KYC expiry check complete"
    );
    return { expired, flagged, checked: overdue.length };
  } catch (err) {
    logger.error({ err: (err as Error).message }, "[Cron] KYC expiry check error");
    return { flagged: 0, error: (err as Error).message };
  }
}
