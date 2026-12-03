/**
 * agentVelocityMonitor.ts — 2026-12-04 (W33, FWA "make-it-impossible" control 6).
 *
 * Agent premium-collection velocity and float anomalies. Agent fraud
 * (premium diversion, ghost policies, bust-out) shows up as abnormal
 * collection velocity BEFORE the money disappears. This monitor:
 *
 *   1. recordPremiumCollection() — called from the premium-collection path
 *      (best-effort, never blocks a legitimate collection).
 *   2. Counts the agent's collections in the trailing window; above
 *      PREMIUM_VELOCITY_MAX_PER_WINDOW (default 50 / 60 min) a durable
 *      agent_velocity_alerts row is written (deduped by the partial unique
 *      index — one open alert per agent+type) and the agent is
 *      AUTOMATICALLY SUSPENDED (agents.isActive=false) with an audit row +
 *      outbox event. Suspension is the fail-closed default: a velocity
 *      breach stops the agent from collecting more until ops reviews.
 *
 * Auto-suspension can be disabled via AGENT_VELOCITY_AUTO_SUSPEND=false for
 * observe-only rollouts, but the alert is always written.
 */
import { and, eq, gte, sql } from "drizzle-orm";

import { agents, auditLog, transactions } from "../../drizzle/schema";
import { agentVelocityAlerts } from "../../drizzle/schema.enhancements";
import type { getDb } from "../db";
import { logger } from "../_core/logger";
import { enqueueOutboxEventBestEffort } from "./outboxEmit";

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const VELOCITY_WINDOW_MINUTES = Number(process.env.AGENT_VELOCITY_WINDOW_MINUTES ?? 60);
export const PREMIUM_VELOCITY_MAX_PER_WINDOW = Number(process.env.AGENT_VELOCITY_MAX_PER_WINDOW ?? 50);
export const AUTO_SUSPEND = process.env.AGENT_VELOCITY_AUTO_SUSPEND !== "false";

/**
 * Record one premium collection and enforce the velocity cap. Best-effort
 * by design (callers wrap in try/catch) EXCEPT the suspension path, which is
 * fail-loud — an agent we failed to suspend after a breach is itself an
 * incident.
 */
export async function recordPremiumCollection(
  db: GateDb,
  input: { agentId: number; amountKobo: number; reference?: string },
): Promise<void> {
  const since = new Date(Date.now() - VELOCITY_WINDOW_MINUTES * 60_000);
  const [row] = await db
    .select({ total: sql<string>`COUNT(*)` })
    .from(transactions)
    .where(
      and(
        eq(transactions.agentId, input.agentId),
        gte(transactions.createdAt, since),
        // Insurance legs = premium collections (tx_type enum has no 'premium*').
        eq(transactions.type, "Insurance"),
      ),
    );
  const observed = Number(row?.total ?? 0);
  if (observed < PREMIUM_VELOCITY_MAX_PER_WINDOW) return;

  // Breach: durable alert (dedup via partial unique index) + auto-suspend.
  await db
    .insert(agentVelocityAlerts)
    .values({
      agentId: input.agentId,
      alertType: "premium_velocity",
      windowMinutes: VELOCITY_WINDOW_MINUTES,
      observedValue: String(observed),
      thresholdValue: String(PREMIUM_VELOCITY_MAX_PER_WINDOW),
      autoSuspended: AUTO_SUSPEND,
    })
    .onConflictDoNothing();

  logger.error(
    `[agentVelocityMonitor] VELOCITY BREACH agent=${input.agentId} collections=${observed}/${PREMIUM_VELOCITY_MAX_PER_WINDOW} in ${VELOCITY_WINDOW_MINUTES}m`,
  );

  if (AUTO_SUSPEND) {
    const res = await db
      .update(agents)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(agents.id, input.agentId), eq(agents.isActive, true)));
    const suspended = (res as unknown as { rowCount?: number }).rowCount ?? 0;
    if (suspended > 0) {
      await db.insert(auditLog).values({
        action: "AGENT_AUTO_SUSPENDED",
        resource: "agent",
        resourceId: String(input.agentId),
        agentId: null,
        metadata: {
          reason: "premium_velocity_breach",
          observed,
          threshold: PREMIUM_VELOCITY_MAX_PER_WINDOW,
          windowMinutes: VELOCITY_WINDOW_MINUTES,
          triggerReference: input.reference ?? null,
        },
        createdAt: new Date(),
      });
      await enqueueOutboxEventBestEffort(db, {
        topic: "agent.auto_suspended",
        eventType: "agent.auto_suspended",
        aggregateId: String(input.agentId),
        aggregateType: "agent",
        payload: {
          agentId: input.agentId,
          reason: "premium_velocity_breach",
          observed,
          threshold: PREMIUM_VELOCITY_MAX_PER_WINDOW,
        },
      });
      logger.error(`[agentVelocityMonitor] AUTO-SUSPENDED agent=${input.agentId} (velocity breach)`);
    }
  }
}
