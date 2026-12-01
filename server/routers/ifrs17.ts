/**
 * 2026-12-01 (W9-B item 1): IFRS17 engine proxy router.
 * Proxies to the ifrs17-engine FastAPI service (ifrs17-engine/app/main.py).
 * Pattern: fetchPythonAnalytics from insuranceKpiDashboard.ts:86
 * (env-var base URL, timeout, honest error propagation — null on any
 * failure, never fabricated numbers).
 *
 * Persistence: act_ifrs17_runs (migration 0107) stores every calculateCsm
 * invocation with cohort/model/input/result/status. listRuns/getRun surface
 * the persisted rows (tenant-scoped for listRuns).
 *
 * Authz: adminProcedure for all procedures (IFRS17 is actuarial/regulatory
 * surface — no member access).
 */

import { TRPCError } from "@trpc/server";
import { eq, desc, and, sql } from "drizzle-orm";
import { z } from "zod";

import { actIfrs17Runs } from "../../drizzle/schema";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

const IFRS17_ENGINE_URL =
  process.env.IFRS17_ENGINE_URL ?? "http://localhost:8110";

// 2026-12-01 (W9-B fix2, R1): explicit response interfaces so the client
// hooks infer real shapes instead of `{}` from the `unknown` fetch wrapper.
interface Ifrs17HealthResponse {
  status: string;
  service?: string;
  note?: string;
}

interface Ifrs17CohortsResponse {
  cohorts: Array<{ year: number; label?: string }>;
}

async function fetchIfrs17(
  path: string,
  body?: Record<string, unknown>
): Promise<unknown> {
  const url = IFRS17_ENGINE_URL + path;
  try {
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export const ifrs17Router = router({
  health: adminProcedure.query(async (): Promise<Ifrs17HealthResponse> => {
    const data = (await fetchIfrs17("/health")) as Ifrs17HealthResponse | null;
    return (
      data ?? {
        status: "unavailable",
        service: "ifrs17-engine",
        note: "Sidecar unreachable — measurements unavailable. (2026-12-01)",
      }
    );
  }),

  discountCurves: adminProcedure.query(async () => {
    return (await fetchIfrs17("/api/v1/discount-curves")) ?? null;
  }),

  cohorts: adminProcedure.query(async (): Promise<Ifrs17CohortsResponse | null> => {
    const data = (await fetchIfrs17("/api/v1/cohorts")) as Ifrs17CohortsResponse | null;
    return data ?? null;
  }),

  lookupDiscountRate: adminProcedure
    .input(z.object({ years: z.number().int().min(1).max(50).default(5) }))
    .query(async ({ input }) => {
      return (
        (await fetchIfrs17(`/api/v1/discount-rates/lookup?years=${input.years}`)) ??
        null
      );
    }),

  calculateRiskAdjustment: adminProcedure
    .input(
      z.object({
        expectedClaims: z.number().min(0),
        confidenceLevel: z.number().min(0.5).max(0.99).default(0.75),
      })
    )
    .query(async ({ input }) => {
      return (
        (await fetchIfrs17(
          `/api/v1/risk-adjustment/calculate?expected_claims=${input.expectedClaims}&confidence_level=${input.confidenceLevel}`
        )) ?? null
      );
    }),

  calculateCsm: adminProcedure
    .input(
      z.object({
        cohortId: z.string().min(1),
        measurementModel: z.enum(["GMM", "PAA", "VFA"]),
        futureCashFlows: z.number().positive(),
        riskAdjustment: z.number().min(0),
        discountRate: z.number().min(0).optional(),
        years: z.number().int().min(1).max(50).default(5),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Database unavailable",
        });
      }
      const tenantId = ctx.user.tenantId;
      if (tenantId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "IFRS17 runs require a tenant affiliation. (2026-12-01)",
        });
      }

      // Insert running row first (persistence before sidecar call).
      const [run] = await db
        .insert(actIfrs17Runs)
        .values({
          tenantId,
          cohortId: input.cohortId,
          measurementModel: input.measurementModel,
          input: {
            futureCashFlows: input.futureCashFlows,
            riskAdjustment: input.riskAdjustment,
            discountRate: input.discountRate,
            years: input.years,
          },
          status: "running",
          createdBy: ctx.user.id,
        })
        .returning();

      const result = await fetchIfrs17("/api/v1/csm/calculate", {
        future_cash_flows: input.futureCashFlows,
        risk_adjustment: input.riskAdjustment,
        discount_rate: input.discountRate,
        years: input.years,
      });

      if (result == null) {
        await db
          .update(actIfrs17Runs)
          .set({
            status: "failed",
            error: "ifrs17-engine unreachable — CSM calculation failed. (2026-12-01)",
            updatedAt: new Date(),
          })
          .where(eq(actIfrs17Runs.id, run.id));
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message:
            "IFRS17 engine is unavailable — the run was recorded as failed. Try again when the sidecar is healthy. (2026-12-01)",
        });
      }

      await db
        .update(actIfrs17Runs)
        .set({
          status: "completed",
          result: result as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(actIfrs17Runs.id, run.id));

      return { runId: run.id, status: "completed", result };
    }),

  listRuns: adminProcedure
    .input(
      z
        .object({
          status: z.enum(["running", "completed", "failed"]).optional(),
          limit: z.number().int().min(1).max(100).default(20),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { runs: [], total: 0 };
      const tenantId = ctx.user.tenantId;
      if (tenantId == null) return { runs: [], total: 0 };

      const where = and(
        eq(actIfrs17Runs.tenantId, tenantId),
        input?.status ? eq(actIfrs17Runs.status, input.status) : undefined
      );
      const rows = await db
        .select()
        .from(actIfrs17Runs)
        .where(where)
        .orderBy(desc(actIfrs17Runs.createdAt))
        .limit(input?.limit ?? 20)
        .offset(input?.offset ?? 0);

      const [{ value }] = await db.select({ value: sql<number>`count(*)` }).from(actIfrs17Runs).where(eq(actIfrs17Runs.tenantId, tenantId));

      return { runs: rows, total: Number(value) };
    }),

  getRun: adminProcedure
    .input(z.object({ runId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return null;
      const tenantId = ctx.user.tenantId;
      const [row] = await db
        .select()
        .from(actIfrs17Runs)
        .where(
          and(
            eq(actIfrs17Runs.id, input.runId),
            tenantId != null
              ? eq(actIfrs17Runs.tenantId, tenantId)
              : undefined
          )
        )
        .limit(1);
      return row ?? null;
    }),
});
