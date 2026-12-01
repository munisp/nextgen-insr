/**
 * Event-based KYC revalidation sweep (2026-12-01, W7-C item 2).
 *
 * Two revalidation triggers, both IDEMPOTENT (watermark per session in
 * kyc_revalidation_tracker — drizzle/0106_w7c_kyb_stakeholders.sql — so a
 * change is never regressed or re-screened twice):
 *
 *  A. CUSTOMER PII CHANGE on a verified session → regress the session to
 *     "pending" (re-verification state). Detection: customers.updatedAt is
 *     newer than the session's last touch AND we have not already regressed
 *     on that exact customers.updatedAt watermark. The regression is a
 *     GUARDED conditional UPDATE (status='verified' in WHERE) so a
 *     concurrent reviewer action is never clobbered, and after regression
 *     the session is no longer verified — it cannot be picked twice.
 *     Member is notified + `kyc.reverification_required` is published to
 *     the kyc-events topic.
 *
 *  B. SANCTIONS RE-SCREEN of verified sessions on a 24h cadence (the OFAC
 *     SDN list refreshes hourly in complianceScreening — a daily re-screen
 *     catches names that became listed after the original verification).
 *     Watermark = kyc_revalidation_tracker.last_screened_at. A HIT moves
 *     the session to "manual_review" (compliance must resolve — same
 *     semantics as the onboarding path). A screening OUTAGE skips the row
 *     WITHOUT advancing its watermark — it is retried next run, never
 *     silently treated as screened.
 *
 * REGISTRATION (server/_core/index.ts is FORBIDDEN to W7-C — the lead
 * applies this one-liner alongside the other cron registrations; written
 * with line comments because the cron string contains a star-slash):
 */
// 2026-12-01 (W7-C item 2): event-based KYC revalidation sweep.
//   scheduleCron("17 */6 * * *", () => {
//     runKycRevalidationSweep().catch(err =>
//       logger.error(`[Cron] kycRevalidationSweep rejected: ${err instanceof Error ? err.message : String(err)}`)
//     );
//   }); // every 6 hours at :17

import { and, desc, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";

import {
  customers,
  kycRevalidationTracker,
  kycSessions,
  notifications,
} from "../../drizzle/schema";
import { logger } from "../_core/logger";
import { getDb, writeAuditLog } from "../db";
import { screenIndividualStrict } from "./complianceScreening";

/** Re-screen verified sessions at most once per 24h (SDN refreshes hourly). */
const RE_SCREEN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 250;

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function notifyMember(
  db: Db,
  userId: number | null,
  type: string,
  title: string,
  message: string,
  metadata: Record<string, unknown>
): Promise<void> {
  if (userId == null) return;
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
      "[KycRevalidation] notification insert failed"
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
    // Loud, never silent (kycExpiryCheck pattern) — durable DB state is the
    // system of record regardless.
    logger.error(
      { err: (err as Error).message },
      "[KycRevalidation] kyc-events publish NOT DELIVERED"
    );
  }
}

async function resolveUserIdForCustomer(
  db: Db,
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

async function upsertTracker(
  db: Db,
  sessionId: number,
  patch: { lastScreenedAt?: Date; lastRegressedPiiAt?: Date }
): Promise<void> {
  await db
    .insert(kycRevalidationTracker)
    .values({ sessionId, ...patch, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: kycRevalidationTracker.sessionId,
      set: { ...patch, updatedAt: new Date() },
    });
}

export interface KycRevalidationSummary {
  piiChangesRegressed: number;
  rescreened: number;
  screeningHits: number;
  screeningDeferred: number; // outage — watermark NOT advanced (retry next run)
  errors: number;
}

export async function runKycRevalidationSweep(): Promise<KycRevalidationSummary> {
  logger.info("[Cron] Running KYC revalidation sweep");
  const db = await getDb();
  const summary: KycRevalidationSummary = {
    piiChangesRegressed: 0,
    rescreened: 0,
    screeningHits: 0,
    screeningDeferred: 0,
    errors: 0,
  };
  if (!db) {
    logger.warn("[Cron] No DB — skipping KYC revalidation sweep");
    return summary;
  }
  const now = new Date();

  // ── A. PII-change regression ───────────────────────────────────────────
  try {
    const changed = await db
      .select({
        sessionId: kycSessions.id,
        customerId: kycSessions.customerId,
        sessionUpdatedAt: kycSessions.updatedAt,
        customerUpdatedAt: customers.updatedAt,
        lastRegressedPiiAt: kycRevalidationTracker.lastRegressedPiiAt,
      })
      .from(kycSessions)
      .innerJoin(customers, eq(kycSessions.customerId, customers.id))
      .leftJoin(
        kycRevalidationTracker,
        eq(kycRevalidationTracker.sessionId, kycSessions.id)
      )
      .where(
        and(
          eq(kycSessions.status, "verified"),
          isNotNull(kycSessions.customerId),
          gt(customers.updatedAt, kycSessions.updatedAt)
        )
      )
      .orderBy(desc(customers.updatedAt))
      .limit(BATCH_SIZE);

    for (const row of changed) {
      // Idempotency: already regressed on THIS customer watermark.
      if (
        row.lastRegressedPiiAt &&
        row.lastRegressedPiiAt >= row.customerUpdatedAt
      ) {
        continue;
      }
      const [regressed] = await db
        .update(kycSessions)
        .set({
          status: "pending",
          rejectionReason:
            "Customer identity details changed after verification — re-verification required (event-based revalidation)",
          updatedAt: now,
        })
        .where(
          and(eq(kycSessions.id, row.sessionId), eq(kycSessions.status, "verified"))
        )
        .returning({ id: kycSessions.id });
      if (!regressed) continue; // concurrent transition — not clobbered

      await upsertTracker(db, row.sessionId, {
        lastRegressedPiiAt: row.customerUpdatedAt,
      });
      summary.piiChangesRegressed++;

      await writeAuditLog({
        agentId: 0,
        action: "kyc_revalidation_pii_regressed",
        resource: "kyc_sessions",
        resourceId: String(row.sessionId),
        status: "success",
        metadata: {
          agentCode: "system",
          customerId: row.customerId,
          customerUpdatedAt: row.customerUpdatedAt.toISOString(),
        },
      });
      const userId =
        row.customerId != null
          ? await resolveUserIdForCustomer(db, row.customerId)
          : null;
      await notifyMember(
        db,
        userId,
        "kyc_reverification_required",
        "Please re-verify your identity",
        "Your identity details were updated, so your KYC verification needs to be renewed.",
        { sessionId: row.sessionId }
      );
      await publishKycEvent({
        eventType: "kyc.reverification_required",
        kycSessionId: row.sessionId,
        customerId: row.customerId,
        trigger: "pii_change",
      });
    }
  } catch (err) {
    summary.errors++;
    logger.error(
      { err: (err as Error).message },
      "[KycRevalidation] PII-change regression pass failed"
    );
  }

  // ── B. Sanctions re-screen (verified, stale watermark) ─────────────────
  try {
    const staleBefore = new Date(now.getTime() - RE_SCREEN_INTERVAL_MS);
    const stale = await db
      .select({
        sessionId: kycSessions.id,
        customerId: kycSessions.customerId,
        firstName: customers.firstName,
        lastName: customers.lastName,
        lastScreenedAt: kycRevalidationTracker.lastScreenedAt,
      })
      .from(kycSessions)
      .innerJoin(customers, eq(kycSessions.customerId, customers.id))
      .leftJoin(
        kycRevalidationTracker,
        eq(kycRevalidationTracker.sessionId, kycSessions.id)
      )
      .where(
        and(
          eq(kycSessions.status, "verified"),
          isNotNull(kycSessions.customerId),
          or(
            isNull(kycRevalidationTracker.lastScreenedAt),
            lt(kycRevalidationTracker.lastScreenedAt, staleBefore)
          )
        )
      )
      .limit(BATCH_SIZE);

    for (const row of stale) {
      const fullName = [row.firstName, row.lastName]
        .filter(Boolean)
        .join(" ")
        .trim();
      if (!fullName) continue;
      const screening = await screenIndividualStrict({ fullName });
      if (screening.status === "unavailable") {
        // Never silently pass: watermark NOT advanced → retried next run.
        summary.screeningDeferred++;
        continue;
      }
      if (!screening.result.passed) {
        const [flagged] = await db
          .update(kycSessions)
          .set({
            status: "manual_review",
            rejectionReason: `Sanctions/PEP re-screening hit (${screening.result.matchedList ?? "unknown list"}, score ${screening.result.matchScore}, ref ${screening.result.referenceId}) — routed to compliance review`,
            updatedAt: now,
          })
          .where(
            and(
              eq(kycSessions.id, row.sessionId),
              eq(kycSessions.status, "verified")
            )
          )
          .returning({ id: kycSessions.id });
        if (!flagged) continue;
        summary.screeningHits++;
        await writeAuditLog({
          agentId: 0,
          action: "kyc_revalidation_screening_hit",
          resource: "kyc_sessions",
          resourceId: String(row.sessionId),
          status: "failure",
          metadata: {
            agentCode: "system",
            customerId: row.customerId,
            matchedList: screening.result.matchedList ?? "unknown",
            matchScore: screening.result.matchScore,
            referenceId: screening.result.referenceId,
          },
        });
        const userId =
          row.customerId != null
            ? await resolveUserIdForCustomer(db, row.customerId)
            : null;
        await notifyMember(
          db,
          userId,
          "kyc_manual_review",
          "Your verification is under review",
          "A routine compliance re-check requires manual review of your verification. We'll notify you once resolved.",
          { sessionId: row.sessionId }
        );
        await publishKycEvent({
          eventType: "kyc.manual_review",
          kycSessionId: row.sessionId,
          customerId: row.customerId,
          trigger: "sanctions_rescreen",
        });
      } else {
        summary.rescreened++;
      }
      // Advance the watermark on ANY completed screening (pass or hit).
      await upsertTracker(db, row.sessionId, { lastScreenedAt: now });
    }
  } catch (err) {
    summary.errors++;
    logger.error(
      { err: (err as Error).message },
      "[KycRevalidation] sanctions re-screen pass failed"
    );
  }

  logger.info({ ...summary }, "[Cron] KYC revalidation sweep complete");
  return summary;
}

