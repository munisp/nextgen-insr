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

import { actIfrs17Runs, actIfrs17Cohorts } from "../../drizzle/schema";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { enqueueOutboxEvent } from "../lib/outboxEmit";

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

  // ── W28: PAA cohort measurement (real data, honest INSUFFICIENT_DATA) ──────
  runPaaMeasurement: adminProcedure
    .input(
      z.object({
        cohortKeys: z.array(z.string().min(1)).min(1).max(50),
        valuationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        confidenceLevel: z.number().min(0.5).max(0.99).default(0.75),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
      }
      const tenantId = ctx.user.tenantId;
      if (tenantId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "IFRS17 runs require a tenant affiliation. (2026-12-03 W28)" });
      }

      const ANALYTICS_URL = process.env.ACTUARIAL_METHODS_URL ?? "http://localhost:8092";

      // Insert running row
      const [run] = await db
        .insert(actIfrs17Runs)
        .values({
          tenantId,
          cohortId: input.cohortKeys.join(","),
          measurementModel: "PAA",
          input: {
            cohortKeys: input.cohortKeys,
            valuationDate: input.valuationDate,
            confidenceLevel: input.confidenceLevel,
          },
          status: "running",
          createdBy: ctx.user.id,
        })
        .returning();

      // Call Python analytics service for PAA measurement
      let result: Record<string, unknown> | null = null;
      try {
        const resp = await fetch(`${ANALYTICS_URL}/actuarial-methods/ifrs17-paa`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cohort_keys: input.cohortKeys,
            valuation_date: input.valuationDate,
            confidence_level: input.confidenceLevel,
            tenant_id: tenantId,
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (resp.ok) {
          result = (await resp.json()) as Record<string, unknown>;
        }
      } catch {
        result = null;
      }

      if (result == null) {
        await db
          .update(actIfrs17Runs)
          .set({
            status: "failed",
            error: "Analytics service unreachable — PAA measurement failed. (2026-12-03 W28)",
            updatedAt: new Date(),
          })
          .where(eq(actIfrs17Runs.id, run.id));
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "PAA measurement service unavailable — the run was recorded as failed. (2026-12-03 W28)",
        });
      }

      const status = String(result.status ?? "completed");

      // Persist cohort rows + outbox in same transaction
      await db.transaction(async (tx) => {
        await tx
          .update(actIfrs17Runs)
          .set({
            status,
            result,
            updatedAt: new Date(),
          })
          .where(eq(actIfrs17Runs.id, run.id));

        const cohorts = Array.isArray(result.cohorts) ? result.cohorts : [];
        for (const c of cohorts as Array<Record<string, unknown>>) {
          if (c.status !== "completed") continue;
          // 2026-12-03 W28: kobo-exact persistence boundary — analytical engine
          // returns float naira; we convert to integer kobo via Math.round(val * 100)
          // before inserting into the bigint kobo column. Never persist float money.
          await tx.insert(actIfrs17Cohorts).values({
            runId: run.id,
            cohortKey: String(c.cohort_key),
            measurementModel: "PAA",
            writtenPremiumKobo: Math.round(Number(c.written_premium) * 100),
            coveragePeriodDays: Number(c.coverage_period_days),
            daysElapsed: Number(c.days_elapsed),
            unearnedPremiumReserveKobo: Math.round(Number(c.unearned_premium_reserve) * 100),
            riskAdjustmentKobo: Math.round(Number(c.risk_adjustment) * 100),
            lrcKobo: Math.round(Number(c.lrc) * 100),
            licKobo: Math.round(Number(c.lic) * 100),
            onerous: Boolean(c.onerous),
            lossComponentKobo: Math.round(Number(c.loss_component) * 100),
            ibnrRunId: c.ibnr_run_id != null ? Number(c.ibnr_run_id) : null,
            inputsHash: String(c.inputs_hash ?? ""),
            codeVersion: String(c.code_version ?? "w28-unknown"),
            tenantId,
          });
        }

        await enqueueOutboxEvent(tx, {
          aggregateId: String(run.id),
          aggregateType: "actuarial.ifrs17_run",
          eventType: "actuarial.run_completed",
          topic: "actuarial.run_completed",
          payload: {
            runId: run.id,
            runType: "ifrs17_paa",
            cohortCount: input.cohortKeys.length,
            valuationDate: input.valuationDate,
            status,
          },
        });
      });

      return { runId: run.id, status, result };
    }),

  listCohorts: adminProcedure
    .input(z.object({ runId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];
      const tenantId = ctx.user.tenantId;
      const rows = await db
        .select()
        .from(actIfrs17Cohorts)
        .where(
          and(
            eq(actIfrs17Cohorts.runId, input.runId),
            tenantId != null ? eq(actIfrs17Cohorts.tenantId, tenantId) : undefined
          )
        )
        .orderBy(desc(actIfrs17Cohorts.createdAt));
      return rows;
    }),
});
