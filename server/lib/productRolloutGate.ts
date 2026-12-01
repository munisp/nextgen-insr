/**
 * productRolloutGate.ts — W10-A (2026-12-01) standalone bind-time rollout gate.
 *
 * Extracted from productRollout.ts so the bind path in
 * insuranceWorkflows.ts can import it without circular router→router
 * dependencies. This is the ONLY place where pilot caps are enforced;
 * no parallel enforcement path exists (honest single-source).
 */
import { TRPCError } from "@trpc/server";
import { and, count, eq } from "drizzle-orm";

import { policies } from "../../drizzle/schema";
import { productRolloutStates } from "../../drizzle/schema.w10a";
import type { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

type RolloutState = "draft" | "filing" | "pilot" | "active" | "suspended" | "retired";

/**
 * Fail-closed rollout gate: refuse to bind products not in pilot|active.
 * For pilot products, enforce pilot caps (max policies + max sum insured).
 * Returns the resolved state so the caller can include it in the bind record.
 */
export async function assertRolloutGate(
  db: Db,
  productId: number,
  sumInsuredKobo: number
): Promise<{ state: RolloutState; pilotMaxPolicies?: number | null; pilotMaxSumInsuredKobo?: number | null }> {
  const [stateRow] = await db
    .select()
    .from(productRolloutStates)
    .where(eq(productRolloutStates.productId, productId))
    .limit(1);
  if (!stateRow) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `ROLLOUT_GATE: product ${productId} has no rollout record — initiateRollout required before any bind`,
    });
  }
  const state = stateRow.state as RolloutState;
  if (state === "retired" || state === "suspended") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `ROLLOUT_GATE: product ${productId} is '${state}' — new binds are blocked (existing policies unaffected)`,
    });
  }
  if (state !== "pilot" && state !== "active") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `ROLLOUT_GATE: product ${productId} is '${state}' — must reach pilot or active before binding`,
    });
  }
  if (state === "pilot") {
    const maxPolicies = stateRow.pilotMaxPolicies ?? null;
    const maxSumKobo = stateRow.pilotMaxSumInsuredKobo != null ? Number(stateRow.pilotMaxSumInsuredKobo) : null;

    const [boundAgg] = await db
      .select({ cnt: count(policies.id) })
      .from(policies)
      .where(and(eq(policies.productId, productId), eq(policies.status, "bound")));
    const boundCount = Number(boundAgg?.cnt ?? 0);
    if (maxPolicies != null && boundCount >= maxPolicies) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          `PILOT_CAP_EXCEEDED: product ${productId} pilot already has ${boundCount} bound policies ` +
          `(max ${maxPolicies}) — no new binds allowed until activateGA`,
      });
    }
    if (maxSumKobo != null && sumInsuredKobo > maxSumKobo) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          `PILOT_CAP_EXCEEDED: sum insured exceeds the pilot max ` +
          `₦${(maxSumKobo / 100).toLocaleString()} for product ${productId}`,
      });
    }
    return { state, pilotMaxPolicies: maxPolicies, pilotMaxSumInsuredKobo: maxSumKobo };
  }
  return { state };
}
