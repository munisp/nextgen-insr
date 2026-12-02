/**
 * claimReserves.ts — W26 (2026-12-05)
 *
 * Case reserves: initial reserve on claim registration (product-as-data formula),
 * reserve movements (increase/decrease with reason + actor + audit),
 * IBNR-relevant fields, reserve adequacy check at settlement.
 *
 * Transaction boundary: EVERY reserve mutation + outbox event is inside
 * db.transaction — a failure in any step rolls back ALL state changes.
 * Fail-closed: unknown/error in formula lookup = route to human (never auto-approve).
 */
import { TRPCError } from "@trpc/server";
import { eq, and, sql, desc } from "drizzle-orm";

import {
  claims,
  claimReserves,
  claimInitialReserveFormulas,
  policies,
  insuranceProducts,
} from "../../drizzle/schema";
import type { getDb } from "../db";
import { enqueueOutboxEvent } from "./outboxEmit";

export type ReserveDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface SetInitialReserveInput {
  claimId: number;
  actorId: number | null;
}

export interface AdjustReserveInput {
  claimId: number;
  newAmount: number;
  reason: string;
  actorId: number | null;
}

/** Severity band from claimed amount (product-as-data heuristic). */
function severityBandFromAmount(amount: number): string {
  if (amount < 50_000) return "low";
  if (amount < 500_000) return "medium";
  if (amount < 5_000_000) return "high";
  return "catastrophic";
}

/**
 * Set initial case reserve on claim registration from the per-LOB formula table.
 * If no formula matches, uses a ₦0 honest default (fail-closed: human must set).
 * Reserve insert + outbox event are atomic (single db.transaction).
 */
export async function setInitialCaseReserve(
  db: ReserveDb,
  input: SetInitialReserveInput
): Promise<{ reserveAmount: number; source: string }> {
  const [claim] = await db
    .select({
      policyId: claims.policyId,
      claimedAmount: claims.claimedAmount,
      claimType: claims.claimType,
    })
    .from(claims)
    .where(eq(claims.id, input.claimId))
    .limit(1);
  if (!claim) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Cannot set reserve: claim ${input.claimId} not found`,
    });
  }

  const [policy] = await db
    .select({ productId: policies.productId })
    .from(policies)
    .where(eq(policies.id, claim.policyId))
    .limit(1);
  const productId = policy?.productId ?? null;

  let lob = "non_life";
  if (productId) {
    const [prod] = await db
      .select({ coverageType: insuranceProducts.coverageType })
      .from(insuranceProducts)
      .where(eq(insuranceProducts.id, productId))
      .limit(1);
    if (prod?.coverageType) lob = String(prod.coverageType);
  }

  const severity = severityBandFromAmount(Number(claim.claimedAmount));
  const now = new Date();

  const tryFormula = async (whereClause: ReturnType<typeof and>) => {
    const rows = await db
      .select()
      .from(claimInitialReserveFormulas)
      .where(whereClause)
      .orderBy(desc(claimInitialReserveFormulas.effectiveFrom))
      .limit(1);
    return rows;
  };

  let formula = await tryFormula(
    and(
      eq(claimInitialReserveFormulas.lob, lob),
      eq(claimInitialReserveFormulas.causeCode, claim.claimType),
      eq(claimInitialReserveFormulas.severityBand, severity),
      eq(claimInitialReserveFormulas.isActive, true),
      sql`${claimInitialReserveFormulas.effectiveFrom} <= ${now}`,
      sql`(${claimInitialReserveFormulas.effectiveTo} IS NULL OR ${claimInitialReserveFormulas.effectiveTo} >= ${now})`
    )
  );

  if (formula.length === 0) {
    formula = await tryFormula(
      and(
        eq(claimInitialReserveFormulas.lob, lob),
        eq(claimInitialReserveFormulas.severityBand, severity),
        eq(claimInitialReserveFormulas.isActive, true),
        sql`${claimInitialReserveFormulas.effectiveFrom} <= ${now}`,
        sql`(${claimInitialReserveFormulas.effectiveTo} IS NULL OR ${claimInitialReserveFormulas.effectiveTo} >= ${now})`
      )
    );
  }

  if (formula.length === 0) {
    formula = await tryFormula(
      and(
        eq(claimInitialReserveFormulas.lob, lob),
        eq(claimInitialReserveFormulas.isActive, true),
        sql`${claimInitialReserveFormulas.effectiveFrom} <= ${now}`,
        sql`(${claimInitialReserveFormulas.effectiveTo} IS NULL OR ${claimInitialReserveFormulas.effectiveTo} >= ${now})`
      )
    );
  }

  let reserveAmount = 0;
  let source = "no_formula_matched";

  if (formula.length > 0) {
    const f = formula[0];
    const base = Number(f.baseAmount);
    const mult = Number(f.multiplier);
    const computed = base * mult;
    const minAmt = Number(f.minAmount);
    const maxAmt = Number(f.maxAmount);
    reserveAmount = Math.max(minAmt, Math.min(maxAmt, computed));
    source = `formula_${f.id}`;
  }

  // Atomic: reserve insert + outbox event inside db.transaction
  return db.transaction(async (tx) => {
    await tx.insert(claimReserves).values({
      claimId: input.claimId,
      reserveAmount: String(reserveAmount),
      reserveType: "rbns",
      reason: `initial_reserve_${source}`,
      setBy: input.actorId,
      movementType: "initial",
      priorAmount: null,
      actorId: input.actorId,
    });

    await enqueueOutboxEvent(tx, {
      aggregateId: String(input.claimId),
      aggregateType: "claim",
      eventType: "reserve.initial_set",
      topic: "claims-events",
      payload: {
        eventType: "reserve.initial_set",
        claimId: input.claimId,
        reserveAmount,
        source,
      },
    });

    return { reserveAmount, source };
  });
}

/** Adjust reserve (increase/decrease) with audit row. Append-only.
 *  Reserve insert + outbox event are atomic (single db.transaction). */
export async function adjustReserve(
  db: ReserveDb,
  input: AdjustReserveInput
) {
  const [claim] = await db
    .select()
    .from(claims)
    .where(eq(claims.id, input.claimId))
    .limit(1);
  if (!claim) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Cannot adjust reserve: claim ${input.claimId} not found`,
    });
  }

  const [latest] = await db
    .select()
    .from(claimReserves)
    .where(eq(claimReserves.claimId, input.claimId))
    .orderBy(desc(claimReserves.id))
    .limit(1);

  const priorAmount = latest ? Number(latest.reserveAmount) : 0;
  const newAmount = input.newAmount;
  const movementType = newAmount >= priorAmount ? "increase" : "decrease";

  return db.transaction(async (tx) => {
    await tx.insert(claimReserves).values({
      claimId: input.claimId,
      reserveAmount: String(newAmount),
      reserveType: latest?.reserveType ?? "rbns",
      reason: input.reason,
      setBy: input.actorId,
      movementType,
      priorAmount: String(priorAmount),
      actorId: input.actorId,
    });

    await enqueueOutboxEvent(tx, {
      aggregateId: String(input.claimId),
      aggregateType: "claim",
      eventType: "reserve.adjusted",
      topic: "claims-events",
      payload: {
        eventType: "reserve.adjusted",
        claimId: input.claimId,
        priorAmount,
        newAmount,
        movementType,
        reason: input.reason,
      },
    });

    return { priorAmount, newAmount, movementType };
  });
}

/**
 * Reserve adequacy check at settlement.
 * Returns { adequate: boolean, currentReserve: number, paidAmount: number, shortfall: number }
 * A shortfall > 0 means the reserve was insufficient.
 */
export async function checkReserveAdequacy(
  db: ReserveDb,
  claimId: number,
  paidAmount: number
): Promise<{ adequate: boolean; currentReserve: number; paidAmount: number; shortfall: number }> {
  const [latest] = await db
    .select()
    .from(claimReserves)
    .where(eq(claimReserves.claimId, claimId))
    .orderBy(desc(claimReserves.id))
    .limit(1);

  const currentReserve = latest ? Number(latest.reserveAmount) : 0;
  const shortfall = Math.max(0, paidAmount - currentReserve);
  const adequate = shortfall <= 0;

  return { adequate, currentReserve, paidAmount, shortfall };
}

/** List reserve history for a claim. */
export async function listReserveHistory(db: ReserveDb, claimId: number) {
  return db
    .select()
    .from(claimReserves)
    .where(eq(claimReserves.claimId, claimId))
    .orderBy(desc(claimReserves.id));
}
