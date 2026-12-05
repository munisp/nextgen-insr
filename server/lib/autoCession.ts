/**
 * autoCession.ts — W5-C (2026-12-01) auto-cession hook above treaty retention.
 *
 * Closes underwriting-audit.md §5 (UW → reinsurance, missing): previously a
 * sum insured above the ₦50M "reinsurance threshold" only produced a
 * conditions STRING (journey-activities.ts:454-456) and the W3-B cession
 * engine (calculateReinsuranceCession/transferReinsurancePremium) was never
 * invoked from any approval path.
 *
 * Contract (per the W5-C dispatch): when an underwriter APPROVES an
 * application whose sum insured exceeds the retention limit of the active
 * treaty covering its class, a cession is computed from the REAL treaty row
 * (reinsurance_treaties.retention_limit — never the hardcoded ₦10M default)
 * and the premium transfer to the reinsurer is attempted. The approval is
 * NEVER blocked on reinsurer/TigerBeetle availability: every attempt is
 * recorded in uw_cession_queue (durable outbox), and failures go
 * status='failed' with last_error + a fluvio event + an audit row
 * (fail-loud), retryable via processCessionQueue.
 */
import { and, asc, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";

import {
  auditLog,
  fluvioEventLog,
  reinsuranceCessions,
  reinsuranceTreaties,
  type ReinsuranceTreaty,
} from "../../drizzle/schema";
import { uwCessionQueue, type UwCessionQueueRow } from "../../drizzle/schema.uw";
import type { getDb } from "../db";
import {
  calculateReinsuranceCession,
  transferReinsurancePremium,
} from "../journey-activities";
// 2026-12-05 (W45a): quota-share cession + treaty capacity check.
import {
  checkTreatyCapacity,
  computeQuotaShareCession,
} from "./quotaShareCession";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface AutoCessionResult {
  ceded: boolean;
  reason?: string;
  queueRowId?: number;
  cessionRef?: string;
  status?: "completed" | "failed";
  error?: string;
}

/** Find the active treaty covering a coverage class at a point in time.
 * Deterministic: lowest id wins when several treaties cover the class. */
async function findActiveTreaty(db: Db, coverageType: string | null): Promise<ReinsuranceTreaty | null> {
  const now = new Date();
  const rows = await db
    .select()
    .from(reinsuranceTreaties)
    .where(
      and(
        eq(reinsuranceTreaties.isActive, true),
        coverageType
          ? or(
              // 2026-12-01 (W5-C fix1, F2a; lead lint fix 2026-12-01): cast to
              // the NON-NULL column type — the previous
              // ReinsuranceTreaty["coverageType"] cast included null and failed
              // eq()'s overload (TS2769). NonNullable<> replaces the
              // typeof-enumValues form, whose import tripped
              // consistent-type-imports (type-position-only usage).
              eq(reinsuranceTreaties.coverageType, coverageType as NonNullable<ReinsuranceTreaty["coverageType"]>),
              isNull(reinsuranceTreaties.coverageType)
            )
          : isNull(reinsuranceTreaties.coverageType),
        lte(reinsuranceTreaties.startDate, now),
        or(isNull(reinsuranceTreaties.endDate), gte(reinsuranceTreaties.endDate, now))
      )
    )
    .orderBy(asc(reinsuranceTreaties.id))
    .limit(1);
  return rows[0] ?? null;
}

async function recordFailure(
  db: Db,
  queueRowId: number,
  attempts: number,
  error: string,
  context: Record<string, unknown>
): Promise<void> {
  await db
    .update(uwCessionQueue)
    .set({ status: "failed", attempts, lastError: error })
    .where(eq(uwCessionQueue.id, queueRowId));
  // Fail-loud: durable event + audit trail. The uw_cession_queue row itself
  // (status='failed' + last_error) is the durable record; the event/audit
  // mirrors must never fail SILENTLY (2026-12-01, W5-C fix1, F3) — catch but
  // log loudly with the cession context.
  try {
    await db.insert(fluvioEventLog).values({
      topic: "underwriting-events",
      payload: { eventType: "underwriting.cession_failed", queueRowId, error, ...context },
      processedAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[uw-cession-LOUD] fluvio_event_log insert FAILED for cession queue row ${queueRowId}: ` +
        `${e instanceof Error ? e.message : String(e)} — uw_cession_queue row remains the durable record`
    );
  }
  try {
    await db.insert(auditLog).values({
      action: "uw.cession_failed",
      resource: "uw_cession_queue",
      resourceId: String(queueRowId),
      metadata: { error, ...context },
      createdAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[uw-cession-LOUD] audit_log insert FAILED for cession queue row ${queueRowId}: ` +
        `${e instanceof Error ? e.message : String(e)} — uw_cession_queue row remains the durable record`
    );
  }
}

/**
 * Attempt the TigerBeetle premium transfer for a queued cession. Exported so
 * reconciliation can retry failed/pending rows (processCessionQueue).
 */
export async function attemptCessionTransfer(
  db: Db,
  row: UwCessionQueueRow,
  treatyReinsurerRef: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const result = await transferReinsurancePremium({
      policyId: row.policyId ?? undefined,
      reinsurerCode: treatyReinsurerRef,
      cessionPremium: Number(row.cessionPremium),
      cessionRef: row.cessionRef,
    });
    await db
      .update(uwCessionQueue)
      .set({
        status: "completed",
        attempts: row.attempts + 1,
        tbTransferId: result.tbTransferId,
        processedAt: new Date(),
        lastError: null,
      })
      .where(eq(uwCessionQueue.id, row.id));
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await recordFailure(db, row.id, row.attempts + 1, error, { cessionRef: row.cessionRef });
    return { ok: false, error };
  }
}

/**
 * Retry pending/failed cession queue rows (reconciliation entry point).
 * Returns per-row outcomes; never throws on individual failures.
 */
export async function processCessionQueue(
  db: Db,
  opts: { limit?: number } = {}
): Promise<{ attempted: number; completed: number; failed: number }> {
  const rows = await db
    .select()
    .from(uwCessionQueue)
    .where(inArray(uwCessionQueue.status, ["failed", "pending"]))
    .orderBy(asc(uwCessionQueue.id))
    .limit(opts.limit ?? 50);
  let completed = 0;
  let failed = 0;
  for (const row of rows) {
    const [treaty] = await db
      .select()
      .from(reinsuranceTreaties)
      .where(eq(reinsuranceTreaties.id, row.treatyId))
      .limit(1);
    if (!treaty) {
      await recordFailure(db, row.id, row.attempts + 1, `treaty ${row.treatyId} no longer exists`, { cessionRef: row.cessionRef });
      failed++;
      continue;
    }
    const reinsurerRef = treaty.reinsurerId != null ? String(treaty.reinsurerId) : treaty.reinsurerName;
    const outcome = await attemptCessionTransfer(db, { ...row, attempts: row.attempts }, reinsurerRef);
    if (outcome.ok) completed++;
    else failed++;
  }
  return { attempted: rows.length, completed, failed };
}

/**
 * The approval-time hook. Called AFTER an underwriting application flips to
 * approved. Never throws — a reinsurer outage must not block the approval
 * (queue + fail-loud per the W5-C dispatch).
 */
export async function triggerAutoCessionForApproval(
  db: Db,
  app: {
    id: number;
    applicationRef: string;
    sumInsured: number;
    premiumAmount: number;
    coverageType: string | null;
  }
): Promise<AutoCessionResult> {
  try {
    const treaty = await findActiveTreaty(db, app.coverageType);
    if (!treaty) {
      return { ceded: false, reason: "no active treaty covers this class — no treaty retention to test" };
    }

    // 2026-12-05 (W45a): QUOTA-SHARE treaties cede a FIXED percentage of
    // EVERY risk (not only the surplus above retention), and the cession
    // must fit inside the treaty capacity (cessionLimit) — measured against
    // real cumulative ceded sums (ri/reinsurance cessions rows + the
    // pending/completed queue). Over-capacity → fail-loud referral, no
    // cession row, never a silent over-commitment.
    if (treaty.type === "quota_share") {
      const pct = Number(treaty.cessionPercentage ?? NaN);
      if (!(pct > 0 && pct <= 100)) {
        return {
          ceded: false,
          reason: `treaty ${treaty.treatyNumber} is quota_share but has no valid cessionPercentage (${treaty.cessionPercentage}) — fail-loud`,
        };
      }
      const premiumKobo = Math.round(app.premiumAmount * 100);
      const sumInsuredKobo = Math.round(app.sumInsured * 100);
      const split = computeQuotaShareCession({
        premiumKobo,
        sumInsuredKobo,
        cessionPercentage: pct,
      });
      if (split.cededSumInsuredKobo <= 0) {
        return { ceded: false, reason: "quota-share ceded amount rounds to zero" };
      }
      // Capacity: cumulative ceded sums from settled cessions + the queue.
      const settled = await db
        .select({ cededSumInsured: reinsuranceCessions.cededSumInsured })
        .from(reinsuranceCessions)
        .where(eq(reinsuranceCessions.treatyId, treaty.id));
      const queuedRows = await db
        .select({ cessionAmount: uwCessionQueue.cessionAmount })
        .from(uwCessionQueue)
        .where(
          and(
            eq(uwCessionQueue.treatyId, treaty.id),
            inArray(uwCessionQueue.status, ["pending", "completed"])
          )
        );
      const alreadyKobo =
        settled.reduce((acc, r) => acc + Math.round(Number(r.cededSumInsured ?? 0) * 100), 0) +
        queuedRows.reduce((acc, r) => acc + Math.round(Number(r.cessionAmount ?? 0) * 100), 0);
      const capacity = checkTreatyCapacity({
        cessionLimitKobo:
          treaty.cessionLimit != null && Number(treaty.cessionLimit) > 0
            ? Math.round(Number(treaty.cessionLimit) * 100)
            : null,
        alreadyCededKobo: alreadyKobo,
        newCededKobo: split.cededSumInsuredKobo,
      });
      if (!capacity.fits) {
        return {
          ceded: false,
          reason:
            `treaty_capacity_exhausted: quota-share cession of ₦${(split.cededSumInsuredKobo / 100).toLocaleString()} ` +
            `exceeds ${treaty.treatyNumber} capacity (headroom ₦${((capacity.headroomKobo ?? 0) / 100).toLocaleString()}) — ` +
            `REFER for facultative placement; no cession recorded (fail-loud)`,
        };
      }
      const cessionRef = `QSCESSION-UW-${app.id}-${treaty.id}`;
      const [existingQs] = await db
        .select()
        .from(uwCessionQueue)
        .where(eq(uwCessionQueue.cessionRef, cessionRef))
        .limit(1);
      if (existingQs) {
        return { ceded: true, queueRowId: existingQs.id, cessionRef, status: existingQs.status as "completed" | "failed" };
      }
      const [queuedQs] = await db
        .insert(uwCessionQueue)
        .values({
          cessionRef,
          applicationId: app.id,
          treatyId: treaty.id,
          coverageType: app.coverageType,
          sumInsured: String(app.sumInsured),
          retentionLimit: treaty.retentionLimit != null ? String(treaty.retentionLimit) : "0",
          cessionAmount: (split.cededSumInsuredKobo / 100).toFixed(2),
          cessionPremium: (split.cededPremiumKobo / 100).toFixed(2),
          cessionPercentage: String(pct),
          status: "pending",
        })
        .returning();
      const reinsurerRefQs = treaty.reinsurerId != null ? String(treaty.reinsurerId) : treaty.reinsurerName;
      const outcomeQs = await attemptCessionTransfer(db, queuedQs, reinsurerRefQs);
      if (!outcomeQs.ok) {
        return { ceded: true, queueRowId: queuedQs.id, cessionRef, status: "failed", error: outcomeQs.error };
      }
      return { ceded: true, queueRowId: queuedQs.id, cessionRef, status: "completed" };
    }

    const retentionLimit = Number(treaty.retentionLimit ?? 0);
    if (!(retentionLimit > 0)) {
      return { ceded: false, reason: `treaty ${treaty.treatyNumber} has no retention limit configured` };
    }
    if (app.sumInsured <= retentionLimit) {
      return { ceded: false, reason: `sum insured within treaty retention (₦${retentionLimit.toLocaleString()})` };
    }
    // Exact-kobo cession math from the W3-B engine, driven by the REAL treaty
    // retention (not the hardcoded ₦10M journey default).
    const cession = await calculateReinsuranceCession({
      treatyId: treaty.id,
      sumInsured: app.sumInsured,
      premiumAmount: app.premiumAmount,
    });
    if (cession.cessionAmount <= 0) {
      return { ceded: false, reason: "computed cession is zero" };
    }
    // Idempotent: one cession per application per treaty.
    const cessionRef = `CESSION-UW-${app.id}-${treaty.id}`;
    const [existing] = await db
      .select()
      .from(uwCessionQueue)
      .where(eq(uwCessionQueue.cessionRef, cessionRef))
      .limit(1);
    if (existing) {
      return { ceded: true, queueRowId: existing.id, cessionRef, status: existing.status as "completed" | "failed" };
    }
    const [queued] = await db
      .insert(uwCessionQueue)
      .values({
        cessionRef,
        applicationId: app.id,
        treatyId: treaty.id,
        coverageType: app.coverageType,
        sumInsured: String(app.sumInsured),
        retentionLimit: String(retentionLimit),
        cessionAmount: String(cession.cessionAmount),
        cessionPremium: String(cession.cessionPremium),
        cessionPercentage: String(cession.cessionPercentage),
        status: "pending",
      })
      .returning();
    const reinsurerRef = treaty.reinsurerId != null ? String(treaty.reinsurerId) : treaty.reinsurerName;
    const outcome = await attemptCessionTransfer(db, queued, reinsurerRef);
    if (!outcome.ok) {
      return { ceded: true, queueRowId: queued.id, cessionRef, status: "failed", error: outcome.error };
    }
    return { ceded: true, queueRowId: queued.id, cessionRef, status: "completed" };
  } catch (e) {
    // Belt-and-braces: the hook itself must never break an approval.
    return {
      ceded: false,
      reason: `auto-cession hook error (approval unaffected): ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
