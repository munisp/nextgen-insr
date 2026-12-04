/**
 * providerBillingFraud.ts — 2026-12-04 (W41): health provider (hospital/lab)
 * billing fraud detection. Closes the gaps called out in the W40 audit:
 * duplicate billing, unbundling, over-tariff billing, and preauth mismatch.
 *
 * Design rules (same discipline as claimFraudGate):
 *  - The signal logic is PURE (assessBillingSignals) — unit-tested with no
 *    DB; the DB wrapper (assessProviderBilling) only gathers inputs.
 *  - Fail-closed: a data-gathering error BLOCKS the claim for review rather
 *    than passing it silently (money path).
 *  - Every signal written to provider_billing_alerts is durable and deduped
 *    by the partial unique index (migration 0130).
 *  - We only flag what we can evidence. No ML black box here — each alert
 *    carries the exact rows that triggered it.
 *
 * Claim linkage: health claims carry metadata->>'providerCode',
 * metadata->>'serviceCode', metadata->>'memberRef', and optionally
 * metadata->>'preAuthRef' (the provider portal binds claims by
 * providerCode; service/preauth refs are stamped by the provider claim
 * path). Claims without providerCode are out of scope for this module —
 * the generic gate still applies to them.
 */

import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, sql } from "drizzle-orm";

import { claims, providerTariffs } from "../../drizzle/schema";
import { providerBillingAlerts, providerPreauths } from "../../drizzle/schema.w10a";
import type { getDb } from "../db";
import { logger } from "../_core/logger";

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

// ─── Tunables (product-as-data, env-overridable) ────────────────────────────
/** Same provider+member+service claimed again within this window = duplicate. */
export const DUPLICATE_WINDOW_DAYS = Number(process.env.PROVIDER_DUPLICATE_WINDOW_DAYS ?? 30);
/** Price tolerance above negotiated tariff before flagging (10%). */
export const OVER_TARIFF_TOLERANCE = Number(process.env.PROVIDER_OVER_TARIFF_TOLERANCE ?? 0.10);
/** Same-day claim count per provider above which velocity flags. */
export const PROVIDER_DAILY_VELOCITY_MAX = Number(process.env.PROVIDER_DAILY_VELOCITY_MAX ?? 40);
/** Claims at/above this amount (kobo) without a preauth ref flag for review. */
export const HIGH_VALUE_PREAUTH_REQUIRED_KOBO = Number(process.env.PROVIDER_PREAUTH_REQUIRED_KOBO ?? 10_000_000); // ₦100k

/**
 * 2026-12-04 (W41): curated unbundling groups — service codes that are
 * components of one procedure and must not be billed separately for the
 * same member on the same incident date. STARTER SET, deliberately small
 * and only containing unambiguous full-bundles; extend with the medical
 * panel's coding review. Codes are the platform's tariff service codes.
 */
export const BUNDLE_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["LAB-FBC", "LAB-FBC-HB", "LAB-FBC-WBC", "LAB-FBC-PLT"], // full blood count vs its components
  ["CONSULT-GEN", "CONSULT-GEN-REVIEW"],                    // initial consult vs same-visit review
  ["LAB-MP", "LAB-MP-RDT", "LAB-MP-MICRO"],                 // malaria panel vs RDT/microscopy components
];

export type BillingAlertType =
  | "duplicate_service"
  | "unbundling"
  | "price_over_tariff"
  | "preauth_mismatch"
  | "no_preauth_high_value"
  | "provider_velocity";

export interface BillingSignal {
  alertType: BillingAlertType;
  severity: "high" | "medium";
  detail: Record<string, unknown>;
}

export interface ClaimBillingInput {
  claimId: number;
  providerCode: string;
  serviceCode: string | null;
  memberRef: string | null;
  preAuthRef: string | null;
  claimedAmountKobo: number;
  incidentDate: Date;
}

export interface PriorClaimRow {
  claimId: number;
  serviceCode: string | null;
  memberRef: string | null;
  claimedAmountKobo: number;
  incidentDate: Date;
}

export interface PreauthRow {
  preAuthRef: string;
  serviceCode: string;
  quotedPriceKobo: number;
}

/** Pure signal assessment — no I/O. */
export function assessBillingSignals(input: {
  claim: ClaimBillingInput;
  priorClaims: PriorClaimRow[];
  sameDayProviderClaimCount: number;
  tariffPriceKobo: number | null;
  preauth: PreauthRow | null;
  now?: Date;
}): BillingSignal[] {
  const { claim, priorClaims, sameDayProviderClaimCount, tariffPriceKobo, preauth } = input;
  const now = input.now ?? new Date();
  const out: BillingSignal[] = [];

  // 1. duplicate_service: same member, same provider, same service code,
  //    within the duplicate window. High — classic double-billing.
  if (claim.serviceCode && claim.memberRef) {
    const dupes = priorClaims.filter(
      (p) =>
        p.claimId !== claim.claimId &&
        p.memberRef === claim.memberRef &&
        p.serviceCode === claim.serviceCode &&
        Math.abs(now.getTime() - p.incidentDate.getTime()) <= DUPLICATE_WINDOW_DAYS * 86_400_000
    );
    if (dupes.length > 0) {
      out.push({
        alertType: "duplicate_service",
        severity: "high",
        detail: {
          serviceCode: claim.serviceCode,
          memberRef: claim.memberRef,
          duplicateClaimIds: dupes.map((d) => d.claimId),
          windowDays: DUPLICATE_WINDOW_DAYS,
        },
      });
    }
  }

  // 2. unbundling: same member, same incident date, services forming a
  //    known bundle group billed as separate line claims. Medium — may be
  //    legitimate (e.g. referral), so it refers rather than auto-blocks.
  if (claim.serviceCode && claim.memberRef) {
    const group = BUNDLE_GROUPS.find((g) => g.includes(claim.serviceCode!));
    if (group) {
      const siblings = priorClaims.filter(
        (p) =>
          p.claimId !== claim.claimId &&
          p.memberRef === claim.memberRef &&
          p.serviceCode != null &&
          group.includes(p.serviceCode) &&
          p.incidentDate.toDateString() === claim.incidentDate.toDateString()
      );
      if (siblings.length > 0) {
        out.push({
          alertType: "unbundling",
          severity: "medium",
          detail: {
            bundleGroup: group,
            thisService: claim.serviceCode,
            siblingClaimIds: siblings.map((s) => s.claimId),
            siblingServices: siblings.map((s) => s.serviceCode),
          },
        });
      }
    }
  }

  // 3. price_over_tariff: claimed > negotiated × (1 + tolerance). High —
  //    the tariff is the contract; exceeding it is billing fraud by
  //    definition (tariff snapshot is the honest reference).
  if (tariffPriceKobo != null && claim.claimedAmountKobo > Math.round(tariffPriceKobo * (1 + OVER_TARIFF_TOLERANCE))) {
    out.push({
      alertType: "price_over_tariff",
      severity: "high",
      detail: {
        claimedKobo: claim.claimedAmountKobo,
        tariffKobo: tariffPriceKobo,
        overagePct: Math.round(((claim.claimedAmountKobo / tariffPriceKobo) - 1) * 10000) / 100,
        tolerancePct: OVER_TARIFF_TOLERANCE * 100,
      },
    });
  }

  // 4. preauth_mismatch: claim cites a preauth whose quoted price or
  //    service code does not match what is being claimed. High.
  if (claim.preAuthRef && preauth) {
    const priceMismatch =
      claim.claimedAmountKobo > Math.round(preauth.quotedPriceKobo * (1 + OVER_TARIFF_TOLERANCE));
    const serviceMismatch = claim.serviceCode != null && preauth.serviceCode !== claim.serviceCode;
    if (priceMismatch || serviceMismatch) {
      out.push({
        alertType: "preauth_mismatch",
        severity: "high",
        detail: {
          preAuthRef: claim.preAuthRef,
          quotedKobo: preauth.quotedPriceKobo,
          claimedKobo: claim.claimedAmountKobo,
          preauthService: preauth.serviceCode,
          claimedService: claim.serviceCode,
          priceMismatch,
          serviceMismatch,
        },
      });
    }
  }

  // 5. no_preauth_high_value: high-value health claim with no preauth
  //    reference at all. Medium — review, not auto-block (emergencies are
  //    real; retroactive preauth exists in health ops).
  if (!claim.preAuthRef && claim.claimedAmountKobo >= HIGH_VALUE_PREAUTH_REQUIRED_KOBO) {
    out.push({
      alertType: "no_preauth_high_value",
      severity: "medium",
      detail: { claimedKobo: claim.claimedAmountKobo, requiredAboveKobo: HIGH_VALUE_PREAUTH_REQUIRED_KOBO },
    });
  }

  // 6. provider_velocity: burst of claims from one provider in a day.
  //    Medium — bust-out billing shows up as a burst before money moves.
  if (sameDayProviderClaimCount > PROVIDER_DAILY_VELOCITY_MAX) {
    out.push({
      alertType: "provider_velocity",
      severity: "medium",
      detail: { sameDayCount: sameDayProviderClaimCount, maxPerDay: PROVIDER_DAILY_VELOCITY_MAX },
    });
  }

  return out;
}

// ─── DB wrapper (gathers inputs, persists alerts, fails closed) ─────────────

function metaStr(meta: unknown, key: string): string | null {
  if (meta && typeof meta === "object") {
    const v = (meta as Record<string, unknown>)[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

function nairaToKoboLocal(v: string | number | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/**
 * Assess one health claim for provider billing fraud. Returns the signals
 * (also persisted, deduped, to provider_billing_alerts). Throws
 * PRECONDITION_FAILED on any data-gathering failure — the caller treats
 * that as fail-closed (block), never pass-through.
 */
export async function assessProviderBilling(
  db: GateDb,
  claim: { id: number; claimedAmount: unknown; incidentDate: Date; metadata: unknown },
  tenantId: number
): Promise<BillingSignal[]> {
  const providerCode = metaStr(claim.metadata, "providerCode");
  if (!providerCode) return []; // not a provider-bound claim; generic gate applies

  const input: ClaimBillingInput = {
    claimId: claim.id,
    providerCode,
    serviceCode: metaStr(claim.metadata, "serviceCode"),
    memberRef: metaStr(claim.metadata, "memberRef"),
    preAuthRef: metaStr(claim.metadata, "preAuthRef"),
    claimedAmountKobo: nairaToKoboLocal(claim.claimedAmount as string | number | null),
    incidentDate: claim.incidentDate,
  };

  let priorClaims: PriorClaimRow[];
  let sameDayCount: number;
  let tariffPriceKobo: number | null = null;
  let preauth: PreauthRow | null = null;
  try {
    const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_DAYS * 86_400_000);
    const priors = await db
      .select({
        id: claims.id,
        claimedAmount: claims.claimedAmount,
        incidentDate: claims.incidentDate,
        metadata: claims.metadata,
      })
      .from(claims)
      .where(
        and(
          sql`${claims.metadata}->>'providerCode' = ${providerCode}`,
          gte(claims.incidentDate, windowStart)
        )
      )
      .orderBy(desc(claims.incidentDate))
      .limit(500);
    priorClaims = priors.map((p) => ({
      claimId: p.id,
      serviceCode: metaStr(p.metadata, "serviceCode"),
      memberRef: metaStr(p.metadata, "memberRef"),
      claimedAmountKobo: nairaToKoboLocal(p.claimedAmount as string | number | null),
      incidentDate: p.incidentDate,
    }));

    const dayStart = new Date(claim.incidentDate);
    dayStart.setHours(0, 0, 0, 0);
    const [cnt] = await db
      .select({ total: sql<string>`COUNT(*)` })
      .from(claims)
      .where(
        and(
          sql`${claims.metadata}->>'providerCode' = ${providerCode}`,
          gte(claims.incidentDate, dayStart)
        )
      );
    sameDayCount = Number(cnt?.total ?? 0);

    if (input.serviceCode) {
      const [tariff] = await db
        .select({ negotiatedPrice: providerTariffs.negotiatedPrice })
        .from(providerTariffs)
        .where(
          and(
            eq(providerTariffs.providerCode, providerCode),
            eq(providerTariffs.serviceCode, input.serviceCode),
            eq(providerTariffs.active, true)
          )
        )
        .limit(1);
      tariffPriceKobo = tariff ? nairaToKoboLocal(tariff.negotiatedPrice as string | number) : null;
    }

    if (input.preAuthRef) {
      const [row] = await db
        .select()
        .from(providerPreauths)
        .where(eq(providerPreauths.preAuthRef, input.preAuthRef))
        .limit(1);
      if (row) {
        preauth = {
          preAuthRef: row.preAuthRef,
          serviceCode: row.serviceCode,
          quotedPriceKobo: nairaToKoboLocal(row.quotedPrice as string | number),
        };
      }
    }
  } catch (err) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `provider_billing_lookup_failed: claim ${claim.id} provider ${providerCode} — ` +
        `${(err as Error).message}. Settlement refuses to proceed (fail-closed).`,
    });
  }

  const signals = assessBillingSignals({
    claim: input,
    priorClaims,
    sameDayProviderClaimCount: sameDayCount,
    tariffPriceKobo,
    preauth,
  });

  // Durable, deduped alert rows. A unique-violation on the partial index
  // means the alert is already open — that is success (dedupe), not an
  // error, so we insert one-by-one and tolerate 23505.
  for (const s of signals) {
    try {
      await db.insert(providerBillingAlerts).values({
        tenantId,
        providerCode,
        claimId: claim.id,
        alertType: s.alertType,
        severity: s.severity,
        detail: s.detail,
        status: "open",
      });
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code !== "23505") {
        // Fail-loud on any non-dedupe insert failure (alert trail is part
        // of the control; silently losing it is not acceptable).
        logger.error({ err: (e as Error).message, claimId: claim.id, alertType: s.alertType },
          "[providerBillingFraud] alert insert failed");
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `provider_billing_alert_persist_failed: ${(e as Error).message}`,
        });
      }
    }
  }

  return signals;
}
