/**
 * apiKeyRotation.ts — 2026-12-04 (W35-P2 #34): API-key rotation sweeper.
 *
 * Keys approaching expiry (14d) emit `partner.key_rotation_due` so the
 * partner gets a rotation window with overlap (issue new → switch → revoke
 * old); expired active keys are revoked automatically. Idempotent: the
 * expiry notice is stamped in apiKeys.metadata->>'rotationNoticed' and the
 * revoke is a status flip.
 */
import { sql } from "drizzle-orm";

import { logger } from "../_core/logger";
import type { getDb } from "../db";

type RotDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const ROTATION_NOTICE_DAYS = 14;

export interface KeyRotationSweepResult {
  notices: number;
  revoked: number;
}

export async function sweepApiKeyRotation(
  db: RotDb,
  now: Date = new Date(),
): Promise<KeyRotationSweepResult> {
  const noticeBefore = new Date(now.getTime() + ROTATION_NOTICE_DAYS * 86_400_000);
  const result: KeyRotationSweepResult = { notices: 0, revoked: 0 };

  // Expiring soon → one rotation notice per key per notice window.
  // Idempotency: api_keys has no metadata column, so the notice is deduped
  // by an existing pending/sent outbox row for the same key+topic.
  const expiring = await db.execute(sql`
    SELECT id, "keyPrefix", name FROM api_keys
     WHERE status = 'active' AND "expiresAt" IS NOT NULL
       AND "expiresAt" > ${now} AND "expiresAt" <= ${noticeBefore}
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  for (const row of (expiring as { rows: Record<string, unknown>[] }).rows) {
    const keyId = Number(row.id);
    const existing = await db.execute(sql`
      SELECT id FROM outbox_messages
       WHERE aggregate_type = 'api_key' AND aggregate_id = ${String(keyId)}
         AND topic = 'partner.key_rotation_due' AND status IN ('pending','sent')
       LIMIT 1
    `);
    if ((existing.rows?.length ?? 0) > 0) continue;
    await db.execute(sql`
      INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
      VALUES ('api_key', ${String(keyId)}, 'partner.key_rotation_due', 'partner.key_rotation_due',
              ${JSON.stringify({ keyId, keyPrefix: row.keyPrefix, name: row.name, noticeDays: ROTATION_NOTICE_DAYS })},
              'pending', ${now})
    `);
    result.notices++;
  }

  // Expired → revoke (fail-closed: an expired key never keeps working).
  const rev = await db.execute(sql`
    UPDATE api_keys SET status = 'revoked', "revokedAt" = ${now}
     WHERE status = 'active' AND "expiresAt" IS NOT NULL AND "expiresAt" <= ${now}
  `);
  result.revoked = rev.rowCount ?? 0;
  if (result.revoked > 0) logger.warn(result, "[ApiKeyRotation] expired keys revoked");
  return result;
}
