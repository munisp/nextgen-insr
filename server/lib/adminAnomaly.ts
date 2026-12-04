/**
 * adminAnomaly.ts — 2026-12-04 (W35-P2 #31): admin action anomaly
 * detection. Privileged-account abuse is the highest-impact insider vector
 * on a payout-capable platform; this watches the audit log for two
 * documented anomaly shapes:
 *   VELOCITY   — > 50 admin actions in 10 minutes by one user
 *   SENSITIVE  — payout/refund/role actions at an unusual hour (00–05 WAT)
 * Anomalies emit an `admin.anomaly_detected` outbox event (security paging
 * consumer) and are logged loud. Detection only — never blocks an action
 * inline (observability contract, same class as Falco alerts).
 */
import { sql } from "drizzle-orm";

import { logger } from "../_core/logger";
import type { getDb } from "../db";

type AnomalyDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const ADMIN_VELOCITY_LIMIT = 50;
export const ADMIN_VELOCITY_WINDOW_MIN = 10;
export const SENSITIVE_ACTIONS = ["PAYOUT", "REFUND", "ROLE_", "SETTLE", "KEY_"];

export interface AdminAnomalyResult {
  velocityAnomalies: number;
  sensitiveAnomalies: number;
}

export async function detectAdminAnomalies(
  db: AnomalyDb,
  now: Date = new Date(),
): Promise<AdminAnomalyResult> {
  const result: AdminAnomalyResult = { velocityAnomalies: 0, sensitiveAnomalies: 0 };
  const windowStart = new Date(now.getTime() - ADMIN_VELOCITY_WINDOW_MIN * 60_000);

  const velocity = await db.execute(sql`
    SELECT "agentId", count(*)::int AS actions
      FROM audit_log
     WHERE "createdAt" >= ${windowStart} AND "agentId" IS NOT NULL
     GROUP BY "agentId"
    HAVING count(*) > ${ADMIN_VELOCITY_LIMIT}
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));

  for (const row of (velocity as { rows: Record<string, unknown>[] }).rows) {
    await emitAnomaly(db, "VELOCITY", { userId: row.userId, actions: Number(row.actions), windowMin: ADMIN_VELOCITY_WINDOW_MIN }, now);
    result.velocityAnomalies++;
  }

  const sensitive = await db.execute(sql`
    SELECT id, "agentId", action FROM audit_log
     WHERE "createdAt" >= ${new Date(now.getTime() - 3_600_000)}
       AND (${sql.join(SENSITIVE_ACTIONS.map((p) => sql`action LIKE ${p + "%"}`), sql` OR `)})
       AND extract(hour FROM "createdAt" AT TIME ZONE 'Africa/Lagos') BETWEEN 0 AND 4
     LIMIT 100
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));

  for (const row of (sensitive as { rows: Record<string, unknown>[] }).rows) {
    await emitAnomaly(db, "SENSITIVE_HOURS", { auditId: Number(row.id), userId: row.userId, action: row.action }, now);
    result.sensitiveAnomalies++;
  }
  if (result.velocityAnomalies + result.sensitiveAnomalies > 0) logger.warn(result, "[AdminAnomaly] anomalies detected");
  return result;
}

async function emitAnomaly(
  db: AnomalyDb,
  kind: string,
  detail: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
    VALUES ('admin_anomaly', ${String(detail.userId ?? "unknown")}, 'admin.anomaly_detected', 'admin.anomaly_detected',
            ${JSON.stringify({ kind, ...detail })}, 'pending', ${now})
  `);
}
