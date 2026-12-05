/**
 * greenLaneClaims.ts — 2026-12-04 (W43a): Lemonade-inspired instant-pay
 * lane, WITHOUT their fraud tolerance. A settlement that passes every
 * existing control cleanly is tagged "green lane" in the outbox event,
 * audit trail, and settlement result — the marker downstream consumers
 * (journey auto-settlement, dashboards, member notifications) use to
 * deliver instant-pay UX. NO control is weakened or skipped: the fraud
 * gate, tri-lock, SoD, beneficiary-of-record, TB compensation and guarded
 * flip all still run; only the latency posture is labeled.
 *
 * Eligibility (all must hold):
 *   - decision 'allowed' from the heuristic-v1 gate (not flag/ring/cyber/
 *     provider-billing model paths — those return early and never reach
 *     this evaluation)
 *   - score comfortably below the settle threshold (score <= threshold ×
 *     marginFactor, default 0.5) — borderline passes are NOT green
 *   - payout amount at/below the configured cap (default ₦50,000; Lemonade
 *     instant pays are small claims, so is this lane)
 *
 * Fail-loud config: a malformed value in systemConfig throws (never a
 * silently mis-sized lane); an ABSENT key falls back to the conservative
 * default and logs — absence degrades to standard behavior, which is the
 * safe direction.
 */

import { eq } from "drizzle-orm";

import { TRPCError } from "@trpc/server";
import { systemConfig } from "../../drizzle/schema";
import type { getDb } from "../db";
import { logger } from "../_core/logger";

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const GREEN_LANE_CONFIG_KEY = "claims.greenLane.maxAmountKobo";
export const GREEN_LANE_DEFAULT_MAX_KOBO = 5_000_000; // ₦50,000
export const GREEN_LANE_MARGIN_FACTOR = 0.5;

/** Load the green-lane cap. Absent → conservative default (logged); malformed → throw (fail-loud). */
export async function loadGreenLaneCapKobo(db: GateDb): Promise<number> {
  const [row] = await db
    .select({ value: systemConfig.value })
    .from(systemConfig)
    .where(eq(systemConfig.key, GREEN_LANE_CONFIG_KEY))
    .limit(1);
  if (!row) {
    logger.warn({ key: GREEN_LANE_CONFIG_KEY, defaultKobo: GREEN_LANE_DEFAULT_MAX_KOBO },
      "[greenLane] config absent — conservative default cap in effect");
    return GREEN_LANE_DEFAULT_MAX_KOBO;
  }
  const parsed = Number(row.value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `green_lane_config_malformed: systemConfig '${GREEN_LANE_CONFIG_KEY}' value '${row.value}' is not a positive number — settlement refuses to label lanes (fail-loud)`,
    });
  }
  return parsed;
}

export interface GreenLaneEvaluation {
  eligible: boolean;
  reasons: string[];
  capKobo: number;
  marginFactor: number;
}

/** Pure eligibility check — no I/O, unit-tested. */
export function evaluateGreenLane(input: {
  decision: "allowed" | "blocked";
  score: number;
  threshold: number | null;
  amountKobo: number;
  capKobo: number;
  marginFactor?: number;
}): GreenLaneEvaluation {
  const margin = input.marginFactor ?? GREEN_LANE_MARGIN_FACTOR;
  const reasons: string[] = [];
  if (input.decision !== "allowed") reasons.push("decision_not_allowed");
  if (input.threshold != null && input.score > input.threshold * margin) {
    reasons.push(`score ${input.score.toFixed(4)} above green margin (${input.threshold} × ${margin})`);
  }
  if (input.amountKobo > input.capKobo) {
    reasons.push(`amount ${input.amountKobo} kobo exceeds green lane cap ${input.capKobo} kobo`);
  }
  return { eligible: reasons.length === 0, reasons, capKobo: input.capKobo, marginFactor: margin };
}
