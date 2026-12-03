/**
 * trialCover.ts — 2026-12-04 (W35, Trust Dividend Rung 0): embedded trial
 * cover. Three months of device cover FREE with a phone purchase, funded
 * from partner margin (₦1,500/partner), auto-converting to ₦1,000/month at
 * renewal. No decision required from the customer at issue; conversion is
 * the moment of choice.
 *
 * Issue is idempotent per device IMEI (a re-sold or re-onboarded device must
 * not stack trial covers). Expiry/conversion is a sweep: expiring trials
 * emit `trial.conversion_due` outbox events (WhatsApp conversion nudge) and
 * lapse to 'expired' after a grace window — honest, nothing auto-bills.
 */
import { sql } from "drizzle-orm";

import { logger } from "../_core/logger";
import type { getDb } from "../db";

type TrialDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const TRIAL_DAYS_DEFAULT = 90;
export const TRIAL_CONVERSION_NOTICE_DAYS = 7;
export const TRIAL_GRACE_DAYS_AFTER_END = 14;

export interface IssueTrialInput {
  partnerProductId: number;
  customerId: number;
  deviceImei?: string;
  partnerFundedKobo: number; // e.g. 150000 (₦1,500)
  conversionPremiumKobo: number; // e.g. 100000 (₦1,000/mo)
  trialDays?: number;
}

export async function issueTrialCover(
  db: TrialDb,
  input: IssueTrialInput,
  now: Date = new Date(),
): Promise<{ trialId: number | null; replayed: boolean }> {
  const days = input.trialDays ?? TRIAL_DAYS_DEFAULT;
  const endsAt = new Date(now.getTime() + days * 86_400_000);
  const ins = await db.execute(sql`
    INSERT INTO trial_covers
      (partner_product_id, customer_id, device_imei, trial_days,
       partner_funded_kobo, conversion_premium_kobo, status, starts_at, ends_at)
    VALUES
      (${input.partnerProductId}, ${input.customerId}, ${input.deviceImei ?? null},
       ${days}, ${input.partnerFundedKobo.toString()}, ${input.conversionPremiumKobo.toString()},
       'active', ${now}, ${endsAt})
    ON CONFLICT (device_imei) WHERE device_imei IS NOT NULL DO NOTHING
    RETURNING id
  `);
  if ((ins.rows?.length ?? 0) === 0) return { trialId: null, replayed: true };
  const trialId = Number((ins.rows[0] as Record<string, unknown>).id);
  await db.execute(sql`
    INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
    VALUES ('trial_cover', ${String(trialId)}, 'trial.issued', 'trial.issued',
            ${JSON.stringify({ trialId, customerId: input.customerId, endsAt: endsAt.toISOString() })},
            'pending', ${now})
  `);
  return { trialId, replayed: false };
}

export interface TrialSweepResult {
  noticeSent: number;
  expired: number;
}

/** Conversion-notice + expiry sweep. Idempotent via status transitions. */
export async function sweepTrialCovers(
  db: TrialDb,
  now: Date = new Date(),
): Promise<TrialSweepResult> {
  const noticeBefore = new Date(now.getTime() + TRIAL_CONVERSION_NOTICE_DAYS * 86_400_000);
  const graceAfter = new Date(now.getTime() - TRIAL_GRACE_DAYS_AFTER_END * 86_400_000);
  const result: TrialSweepResult = { noticeSent: 0, expired: 0 };

  // Trials nearing end → one conversion_due event (guarded by a metadata
  // flag so replayed sweeps don't re-notify).
  const due = await db.execute(sql`
    SELECT id, customer_id, conversion_premium_kobo, ends_at
      FROM trial_covers
     WHERE status = 'active' AND ends_at <= ${noticeBefore} AND ends_at > ${graceAfter}
       AND (metadata->>'conversionNotified') IS DISTINCT FROM 'true'
  `).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  for (const row of (due as { rows: Record<string, unknown>[] }).rows) {
    const trialId = Number(row.id);
    await db.execute(sql`
      INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
      VALUES ('trial_cover', ${String(trialId)}, 'trial.conversion_due', 'trial.conversion_due',
              ${JSON.stringify({ trialId, customerId: Number(row.customer_id), conversionPremiumKobo: String(row.conversion_premium_kobo), endsAt: String(row.ends_at) })},
              'pending', ${now})
    `);
    await db.execute(sql`
      UPDATE trial_covers
         SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"conversionNotified":"true"}'::jsonb,
             updated_at = ${now}
       WHERE id = ${trialId}
    `);
    result.noticeSent++;
  }

  // Trials past grace with no conversion → expired (honest lapse, no auto-bill).
  const lapsed = await db.execute(sql`
    UPDATE trial_covers SET status = 'expired', updated_at = ${now}
     WHERE status = 'active' AND ends_at <= ${graceAfter}
  `);
  result.expired = lapsed.rowCount ?? 0;
  logger.info(result, "[TrialCover] sweep complete");
  return result;
}
