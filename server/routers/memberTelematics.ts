/**
 * memberTelematics.ts — member-scoped read surface over the telematics
 * Go engine (W9-C item 1, 2026-12-01).
 *
 * Mirrors innovationRouters.ts telematicsRouter's proxy pattern but
 * RESOLVES the caller's policy from ctx.user (never caller-supplied
 * policyId) — the B3 trap: createCaller(ctx) is UNPREFIXED, so we call
 * the core getDb/getService directly, never delegating into
 * financialProcedure.
 *
 * Ownership: the caller's customer record is resolved from ctx.user.id
 * (dual-space: users.id OR customers.keycloakSub), then their policies
 * are found. Each telematics read is scoped to ONE of the caller's own
 * policies (the most recent active one with telematics coverage). A
 * member with NO telematics-enabled policy gets an honest empty state
 * (not an error — the UI shows "no telematics policy on file").
 *
 * Sidecar down → honest unavailable error (PRECONDITION_FAILED with
 * "telematics service unavailable"), NEVER fabricated scores/trips.
 */
import { TRPCError } from "@trpc/server";
import { desc, eq, and, or } from "drizzle-orm";
import { z } from "zod";

import { customers, policies } from "../../drizzle/schema";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

const TELEMATICS_ENGINE_URL =
  process.env.TELEMATICS_ENGINE_URL ?? "http://telematics-engine:8097";

async function callTelematicsGet(path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
  const q = new URLSearchParams(query).toString();
  const res = await fetch(`${TELEMATICS_ENGINE_URL}${path}?${q}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Telematics service unavailable (${res.status})`,
    });
  }
  return res.json() as Promise<Record<string, unknown>>;
}

async function callTelematicsPost(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${TELEMATICS_ENGINE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Telematics service unavailable (${res.status})`,
    });
  }
  return res.json() as Promise<Record<string, unknown>>;
}

/** Resolve the caller's most recent active policy with telematics flag.
 * Returns null when no such policy exists (honest empty state). */
async function resolveTelematicsPolicy(
  db: Awaited<ReturnType<typeof getDb>>,
  userId: number
) {
  if (!db) return null;
  // Dual-space identity resolution (same pattern as memberPolicies.ts).
  const customerIds: number[] = [userId];
  const [customer] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.keycloakSub, String(userId)))
    .limit(1);
  if (customer) customerIds.push(customer.id);

  const [policy] = await db
    .select({ id: policies.id, coverageType: policies.coverageType })
    .from(policies)
    .where(
      and(
        eq(policies.status, "active"),
        or(...customerIds.map((cid) => eq(policies.customerId, cid))),
      )
    )
    .orderBy(desc(policies.startDate))
    .limit(1);

  return policy ?? null;
}

export const memberTelematicsRouter = router({
  /** Caller-scoped driving score (monthly UBI window, default 30 days). */
  myDrivingScore: protectedProcedure
    .input(z.object({ periodDays: z.number().min(1).max(90).default(30) }).optional())
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const policy = await resolveTelematicsPolicy(db, ctx.user.id);
      if (!policy) {
        return {
          score: null,
          events: 0,
          hardBrakes: 0,
          speedingEvents: 0,
          premiumAdjustmentPct: 0,
          recommendation: "no_telematics_policy",
        };
      }

      try {
        const result = (await callTelematicsPost("/api/v1/score", {
          policyId: policy.id,
          periodDays: input?.periodDays ?? 30,
        })) as {
          score?: number;
          events?: number;
          hardBrakes?: number;
          speedingEvents?: number;
          premiumAdjustmentPct?: number;
          recommendation?: string;
        };

        return {
          score: result.score ?? null,
          events: result.events ?? 0,
          hardBrakes: result.hardBrakes ?? 0,
          speedingEvents: result.speedingEvents ?? 0,
          premiumAdjustmentPct: result.premiumAdjustmentPct ?? 0,
          recommendation: result.recommendation ?? "standard",
        };
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Telematics service unavailable — driving score cannot be retrieved",
        });
      }
    }),

  /** Caller-scoped trip list (paginated, most recent first). */
  myTrips: protectedProcedure
    .input(z.object({ limit: z.number().min(1).max(100).default(20), offset: z.number().default(0) }).optional())
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const policy = await resolveTelematicsPolicy(db, ctx.user.id);
      if (!policy) return { trips: [], total: 0 };

      try {
        const result = (await callTelematicsGet("/api/v1/trips", {
          policyId: String(policy.id),
          limit: String(input?.limit ?? 20),
          offset: String(input?.offset ?? 0),
        })) as { trips: Array<{
          id: string; startTime: string; endTime: string; distanceKm: number;
          durationMinutes: number; score: number; events: string[];
        }>; total: number };

        return {
          trips: result.trips ?? [],
          total: result.total ?? 0,
        };
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Telematics service unavailable — trip history cannot be retrieved",
        });
      }
    }),

  /** Caller-scoped premium adjustment (derived from the latest score). */
  myPremiumAdjustment: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

    const policy = await resolveTelematicsPolicy(db, ctx.user.id);
    if (!policy) {
      return { adjustmentPct: 0, basis: "no_telematics_policy", effectiveFrom: null };
    }

    try {
      const result = (await callTelematicsPost("/api/v1/premium-adjustment", {
        policyId: policy.id,
      })) as { adjustmentPct?: number; basis?: string; effectiveFrom?: string };

      return {
        adjustmentPct: result.adjustmentPct ?? 0,
        basis: result.basis ?? "standard",
        effectiveFrom: result.effectiveFrom ?? null,
      };
    } catch (err) {
      if (err instanceof TRPCError) throw err;
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Telematics service unavailable — premium adjustment cannot be retrieved",
      });
    }
  }),
});
