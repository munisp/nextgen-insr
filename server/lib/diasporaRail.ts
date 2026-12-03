/**
 * diasporaRail.ts — 2026-12-04 (W35, Trust Dividend Beachhead 2): the
 * diaspora rail. "Cover my parents" — priced in USD/GBP, paid in naira,
 * claim settled to the beneficiary's bank account, sender notified on
 * WhatsApp. CAC is a revenue share with the remittance partner, not a media
 * buy.
 *
 * This module is the ledger spine for that rail:
 *   - recordRemittanceEvent: idempotent webhook intake per
 *     (partner_code, event_ref) — remittance partners retry, we must not
 *     double-quote.
 *   - FX: DIASPORA_FX_RATES_JSON (e.g. {"USD":1550.00,"GBP":1980.00}) with a
 *     bounded staleness comment; UNKNOWN CURRENCY = fail-closed rejection,
 *     never an assumed rate.
 *   - Product: DIASPORA_FAMILY_SHIELD product pack (hospital cash + funeral
 *     cash + household accident, monthly, per-beneficiary) priced in source
 *     currency and converted to the naira premium the ledger bills.
 */
import { sql } from "drizzle-orm";

import { logger } from "../_core/logger";
import type { getDb } from "../db";

type DiasporaDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const DIASPORA_PRODUCT_CODE = "DIASPORA_FAMILY_SHIELD";

/** Monthly price per beneficiary in source currency (minor units: cents/pence). */
export const DIASPORA_PACK_PRICE_SOURCE_MINOR: Record<string, number> = {
  USD: 1500, // $15/month
  GBP: 1200, // £12/month
  CAD: 2000, // C$20/month
};

export interface FxTable {
  [currency: string]: number; // naira per 1 unit of source currency
}

/** Fail-closed FX table: unknown/missing config THROWS, never assumes. */
export function loadFxTable(raw: string | undefined): FxTable {
  if (!raw) throw new Error("DIASPORA_FX_RATES_JSON is required for diaspora FX conversion");
  const parsed = JSON.parse(raw) as FxTable;
  for (const [ccy, rate] of Object.entries(parsed)) {
    if (!/^[A-Z]{3}$/.test(ccy) || !(rate > 0)) {
      throw new Error(`DIASPORA_FX_RATES_JSON malformed at ${ccy}`);
    }
  }
  return parsed;
}

/** Convert a source-currency minor-unit price to naira kobo. */
export function sourceMinorToNairaKobo(minor: number, currency: string, fx: FxTable): number {
  const rate = fx[currency];
  if (!rate) throw new Error(`No FX rate for ${currency} — refusing to quote diaspora product`);
  return Math.round((minor / 100) * rate * 100);
}

export interface RemittanceEventInput {
  partnerCode: string;
  eventRef: string;
  senderRef: string;
  beneficiaryCustomerId?: number;
  amountSource: number; // major units
  sourceCurrency: string;
  payload?: Record<string, unknown>;
}

/**
 * Idempotent webhook intake. Returns { replayed: true } when the partner
 * re-delivers the same event_ref.
 */
export async function recordRemittanceEvent(
  db: DiasporaDb,
  input: RemittanceEventInput,
): Promise<{ eventId: number | null; replayed: boolean }> {
  const ins = await db.execute(sql`
    INSERT INTO diaspora_remittance_events
      (partner_code, event_ref, sender_ref, beneficiary_customer_id,
       amount_source, source_currency, status, payload)
    VALUES
      (${input.partnerCode}, ${input.eventRef}, ${input.senderRef},
       ${input.beneficiaryCustomerId ?? null}, ${input.amountSource},
       ${input.sourceCurrency}, 'received', ${JSON.stringify(input.payload ?? {})})
    ON CONFLICT (partner_code, event_ref) DO NOTHING
    RETURNING id
  `);
  if ((ins.rows?.length ?? 0) === 0) return { eventId: null, replayed: true };
  return { eventId: Number((ins.rows[0] as Record<string, unknown>).id), replayed: false };
}

/**
 * Quote the diaspora pack for N beneficiaries: naira premium from source
 * price via the fail-closed FX table; persists the quote on the event row.
 */
export async function quoteDiasporaPack(
  db: DiasporaDb,
  eventId: number,
  beneficiaryCount: number,
): Promise<{ monthlyPremiumKobo: number; sourceCurrency: string; fxRate: number }> {
  if (!Number.isInteger(beneficiaryCount) || beneficiaryCount < 1 || beneficiaryCount > 10) {
    throw new Error("beneficiaryCount must be 1..10");
  }
  const rows = await db.execute(sql`
    SELECT source_currency FROM diaspora_remittance_events WHERE id = ${eventId} LIMIT 1
  `);
  const currency = String((rows.rows[0] as Record<string, unknown> | undefined)?.source_currency ?? "");
  const fx = loadFxTable(process.env.DIASPORA_FX_RATES_JSON);
  const minor = DIASPORA_PACK_PRICE_SOURCE_MINOR[currency];
  if (!minor) throw new Error(`Diaspora pack not priced in ${currency}`);
  const monthlyPremiumKobo = sourceMinorToNairaKobo(minor * beneficiaryCount, currency, fx);
  await db.execute(sql`
    UPDATE diaspora_remittance_events
       SET status = 'quoted', product_code = ${DIASPORA_PRODUCT_CODE},
           amount_ngn = ${monthlyPremiumKobo / 100}, fx_rate = ${fx[currency]}, updated_at = now()
     WHERE id = ${eventId} AND status = 'received'
  `);
  logger.info({ eventId, monthlyPremiumKobo, currency }, "[Diaspora] pack quoted");
  return { monthlyPremiumKobo, sourceCurrency: currency, fxRate: fx[currency] };
}
