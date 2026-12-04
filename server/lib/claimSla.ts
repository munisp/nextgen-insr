/**
 * claimSla.ts — 2026-12-01 (W5-B item 4): claims SLA engine.
 *
 * A REAL engine (not a constants file): per-LoB SLA targets live in the
 * claim_sla_targets table (migration 0102, NAICOM-aligned — acknowledgment
 * ≤24h, settlement ≤30d life / ≤90d non-life, the same windows the read-only
 * report in server/routers/naicomCompliance.ts measures), the sweep computes
 * per-claim deadlines from the claim's reportedDate, detects breaches, and
 * ESCALATES:
 *
 *   - ack breach            (claim still 'submitted' past the ack window)
 *   - first_response breach (no substantive handling past the response window)
 *   - settlement breach     (any non-terminal claim past the settlement
 *                            window) → claim flips to 'escalated' (a real
 *                            transition into a state that previously had NO
 *                            writer) with a claim_workflow_events row,
 *                            audit row and Fluvio event.
 *
 * Idempotent: claim_sla_breaches has UNIQUE (claim_id, sla_type) — replayed
 * sweeps record each breach exactly once.
 *
 * Fail-closed config: no active targets (or an unreadable table) THROWS —
 * the sweep never silently assumes windows.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";

import { auditLog, claims, claimWorkflowEvents } from "../../drizzle/schema";
import type { getDb } from "../db";
import { logger } from "../_core/logger";

type SlaDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface ClaimSlaTarget {
  lob: string;
  ackSlaHours: number;
  firstResponseSlaHours: number;
  settlementSlaDays: number;
  escalateToRole: string;
}

export interface ClaimSlaDeadlines {
  ackDeadlineAt: Date;
  firstResponseDeadlineAt: Date;
  settlementDeadlineAt: Date;
}

/** Non-terminal claim states the SLA clock still runs against. */
export const SLA_OPEN_CLAIM_STATUSES = [
  "submitted",
  "under_review",
  "investigation",
  "pending_adjudication",
  "appealed",
  "approved",
  "partially_approved",
  "escalated",
] as const;

/**
 * LoB classification from the POLICY's coverage type (not the free-text
 * claimType). Mirrors the NAICOM report taxonomy (life / group_life /
 * annuity → life, everything else → non-life).
 */
export function lobForCoverageType(coverageType: string | null | undefined): "life" | "non_life" {
  return ["life", "group_life", "annuity"].includes((coverageType ?? "").toLowerCase())
    ? "life"
    : "non_life";
}

/** Pure: pick the target row for an LoB, falling back to '*' (fail-loud). */
export function resolveClaimSlaTarget(
  targets: readonly ClaimSlaTarget[],
  lob: "life" | "non_life",
): ClaimSlaTarget {
  const specific = targets.find((t) => t.lob === lob);
  if (specific) return specific;
  const fallback = targets.find((t) => t.lob === "*");
  if (fallback) return fallback;
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: `claim_sla_targets_missing: no active SLA target for lob '${lob}' and no '*' fallback (migration 0102 seeds both)`,
  });
}

/** Pure: per-claim deadlines from the reported date. */
export function computeClaimSlaDeadlines(
  reportedDate: Date,
  target: ClaimSlaTarget,
): ClaimSlaDeadlines {
  const base = reportedDate.getTime();
  return {
    ackDeadlineAt: new Date(base + target.ackSlaHours * 3_600_000),
    firstResponseDeadlineAt: new Date(base + target.firstResponseSlaHours * 3_600_000),
    settlementDeadlineAt: new Date(base + target.settlementSlaDays * 86_400_000),
  };
}

/** Load active SLA targets. FAILS LOUD when unseeded (fail-closed config). */
export async function loadClaimSlaTargets(db: SlaDb): Promise<ClaimSlaTarget[]> {
  const res = await db.execute(sql`
    SELECT lob, ack_sla_hours, first_response_sla_hours, settlement_sla_days, escalate_to_role
    FROM claim_sla_targets
    WHERE is_active = true
  `);
  const targets = (res.rows as Record<string, unknown>[]).map((r) => ({
    lob: String(r.lob),
    ackSlaHours: Number(r.ack_sla_hours),
    firstResponseSlaHours: Number(r.first_response_sla_hours),
    settlementSlaDays: Number(r.settlement_sla_days),
    escalateToRole: String(r.escalate_to_role),
  }));
  if (targets.length === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "claim_sla_targets_unseeded: no active rows in claim_sla_targets (migration 0102 seeds NAICOM-aligned defaults) — refusing to sweep with assumed windows (fail-closed)",
    });
  }
  return targets;
}

export interface ClaimSlaSweepResult {
  checked: number;
  ackBreaches: number;
  firstResponseBreaches: number;
  settlementBreaches: number;
  escalated: number;
}

/**
 * Detect + record + escalate SLA breaches across open claims. Safe to run
 * on any cadence (cron / admin trigger) — breach rows are unique per
 * (claim, sla_type).
 */
export async function sweepClaimSlaBreaches(
  db: SlaDb,
  opts: { now?: Date; limit?: number } = {},
): Promise<ClaimSlaSweepResult> {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
  const targets = await loadClaimSlaTargets(db); // fail-loud

  const openClaims = await db.execute(sql`
    SELECT c.id, c.status, c."reportedDate", c."claimType", p."coverageType"
    FROM claims c
    JOIN policies p ON p.id = c."policyId"
    WHERE c.status IN (${sql.join(SLA_OPEN_CLAIM_STATUSES.map((s) => sql`${s}`), sql`, `)})
    ORDER BY c.id
    LIMIT ${limit}
  `);

  const result: ClaimSlaSweepResult = {
    checked: 0,
    ackBreaches: 0,
    firstResponseBreaches: 0,
    settlementBreaches: 0,
    escalated: 0,
  };

  for (const row of openClaims.rows as Record<string, unknown>[]) {
    result.checked++;
    const claimId = Number(row.id);
    const status = String(row.status);
    const reportedDate = new Date(String(row.reportedDate));
    if (!Number.isFinite(reportedDate.getTime())) continue;
    const lob = lobForCoverageType(row.coverageType as string | null);
    const target = resolveClaimSlaTarget(targets, lob);
    const deadlines = computeClaimSlaDeadlines(reportedDate, target);

    const recordBreach = async (
      slaType: "ack" | "first_response" | "settlement",
      deadlineAt: Date,
      escalated: boolean,
    ): Promise<boolean> => {
      const ins = await db.execute(sql`
        INSERT INTO claim_sla_breaches (claim_id, sla_type, deadline_at, breached_at, escalated, metadata)
        VALUES (${claimId}, ${slaType}, ${deadlineAt}, ${now}, ${escalated},
                ${JSON.stringify({ lob, status, target: target.lob })})
        ON CONFLICT (claim_id, sla_type) DO NOTHING
        RETURNING id
      `);
      if ((ins.rows?.length ?? 0) === 0) return false; // already recorded
      await db.insert(claimWorkflowEvents).values({
        claimId,
        eventType: "claim.sla_breach",
        triggeredBy: null,
        payload: { slaType, deadlineAt: deadlineAt.toISOString(), lob, status, escalated },
      });
      try {
        await db.insert(auditLog).values({
          action: "CLAIM_SLA_BREACH",
          resource: "claim",
          resourceId: String(claimId),
          agentId: null,
          metadata: { slaType, deadlineAt: deadlineAt.toISOString(), lob, status, escalated },
          createdAt: now,
        });
      } catch {
        // audit is non-blocking; the breach row is the durable record
      }
      return true;
    };

    // Acknowledgment: claim still untouched in 'submitted' past the ack window.
    if (status === "submitted" && now > deadlines.ackDeadlineAt) {
      if (await recordBreach("ack", deadlines.ackDeadlineAt, false)) result.ackBreaches++;
    }

    // First response: no substantive handling (still pre-assignment) past
    // the response window.
    if (
      ["submitted", "pending_adjudication"].includes(status) &&
      now > deadlines.firstResponseDeadlineAt
    ) {
      if (await recordBreach("first_response", deadlines.firstResponseDeadlineAt, false)) {
        result.firstResponseBreaches++;
      }
    }

    // Settlement: any non-terminal claim past the settlement window →
    // breach + ESCALATE (real 'escalated' transition, guarded so a
    // concurrently decided claim is never regressed).
    if (now > deadlines.settlementDeadlineAt) {
      // 2026-12-04 (W35, Premiere C4): the promise has a price — accrue the
      // published ₦5,000/working-day penalty on EVERY sweep while the breach
      // stays open (not only on first detection). Fail-soft on accrual
      // errors: the breach/escalation record is the primary artifact.
      try {
        const breachRow = await db.execute(sql`
          SELECT id FROM claim_sla_breaches
           WHERE claim_id = ${claimId} AND sla_type = 'settlement' LIMIT 1
        `);
        const breachId = Number((breachRow.rows[0] as Record<string, unknown> | undefined)?.id);
        if (Number.isFinite(breachId) && breachId > 0) {
          const { accrueSlaPenalty } = await import("./claimSlaPenalty");
          await accrueSlaPenalty(db, claimId, breachId, deadlines.settlementDeadlineAt, now);
        }
      } catch (penErr) {
        logger.error({ err: (penErr as Error).message, claimId }, "[ClaimSla] penalty accrual failed");
      }
      if (await recordBreach("settlement", deadlines.settlementDeadlineAt, true)) {
        result.settlementBreaches++;
        if (status !== "escalated") {
          const flip = await db
            .update(claims)
            .set({ status: "escalated", updatedAt: now })
            .where(
              and(
                eq(claims.id, claimId),
                inArray(
                  claims.status,
                  SLA_OPEN_CLAIM_STATUSES.filter((s) => s !== "escalated"),
                ),
              ),
            )
            .returning({ id: claims.id });
          if (flip.length > 0) {
            result.escalated++;
            await db.insert(claimWorkflowEvents).values({
              claimId,
              eventType: "claim.escalated",
              toStatus: "escalated",
              triggeredBy: null,
              payload: {
                reason: `settlement SLA breached (${target.settlementSlaDays}d ${lob} window, deadline ${deadlines.settlementDeadlineAt.toISOString()})`,
                escalateToRole: target.escalateToRole,
                source: "claimSla.sweep",
              },
            });
          }
        }
      }
    }
  }

  return result;
}
