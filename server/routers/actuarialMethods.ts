/**
 * actuarialMethods.ts — W27: actuarial methods core router (GLM + IBNR).
 *
 * Procedures:
 *   - runGlmPricing: Poisson frequency + Gamma severity GLMs + Bühlmann-Straub
 *   - runIbnr: chain-ladder or Bornhuetter-Ferguson on real triangles
 *   - health: service health probe
 *
 * Every run is persisted with inputs_hash + code_version + outputs.
 * Outbox event (actuarial.run_completed) emitted inside the SAME transaction.
 *
 * FAIL-CLOSED: unavailable engine → block or route-to-manual, never default
 * numbers. GLM/IBNR results are ADVISORY until approved.
 *
 * 2026-12-03 W27: actuarial methods core, part 1 of 2.
 */

import { createHash } from "node:crypto";

import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { actGlmRuns, actIbnrRuns, actProductLines } from "../../drizzle/schema";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import {
  actuarialMethodsHealth,
  runGlmPricing,
  runIbnr,
} from "../lib/actuarialMethodsClient";
import { enqueueOutboxEvent } from "../lib/outboxEmit";

function requireDb(db: Awaited<ReturnType<typeof getDb>>) {
  if (!db) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
  }
  return db;
}

function codeVersion(): string {
  return process.env.GIT_COMMIT ?? "w27-unknown";
}

// ── Input schemas ───────────────────────────────────────────────────────────

const glmPricingInput = z.object({
  productLine: z.string().min(1).max(64),
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  segmentCol: z.string().max(64).optional(),
});

const ibnrInput = z.object({
  productLine: z.string().min(1).max(64),
  valuationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  method: z.enum(["chainladder", "bf"]),
  triangleType: z.enum(["paid", "incurred"]).optional().default("paid"),
  expectedLossRatio: z.number().min(0).max(1).optional(),
  earnedPremiumByOrigin: z.record(z.string(), z.number()).optional(),
});

// ── Router ──────────────────────────────────────────────────────────────────

export const actuarialMethodsRouter = router({
  /**
   * Run GLM pricing (Poisson freq + Gamma sev + Bühlmann-Straub).
   * Persisted to act_glm_runs with outbox event in same transaction.
   */
  runGlmPricing: adminProcedure
    .input(glmPricingInput)
    .mutation(async ({ input }) => {
      const db = requireDb(await getDb());

      // Resolve product line ID
      const [lineRow] = await db
        .select({ id: actProductLines.id })
        .from(actProductLines)
        .where(eq(actProductLines.code, input.productLine as never))
        .limit(1);
      const productLineId = lineRow?.id ?? null;

      // Call Python service (fail-closed)
      const result = await runGlmPricing({
        productLine: input.productLine,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        segmentCol: input.segmentCol,
      });

      // Build deterministic inputs hash
      const inputsHash = createHash("sha256")
        .update(JSON.stringify({ ...input, segmentCol: input.segmentCol ?? "coverage_type" }))
        .digest("hex")
        .slice(0, 32);

      // Persist in transaction + outbox (atomic)
      const run = await db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(actGlmRuns)
          .values({
            productLineId,
            runType: "pricing",
            inputsHash,
            codeVersion: codeVersion(),
            freqOutput: result.frequency,
            sevOutput: result.severity,
            blendedPremium: result.blendedPremium,
            portfolioStats: {
              portfolioPurePremium: result.portfolioPurePremium,
              exposureCount: result.frequency.exposureCount,
              claimCount: result.frequency.claimCount,
            },
            status: "completed",
          })
          .returning({ id: actGlmRuns.id });

        await enqueueOutboxEvent(tx, {
          aggregateId: String(inserted.id),
          aggregateType: "actuarial.glm_run",
          eventType: "actuarial.run_completed",
          topic: "actuarial.run_completed",
          payload: {
            runId: inserted.id,
            runType: "glm_pricing",
            productLine: input.productLine,
            periodStart: input.periodStart,
            periodEnd: input.periodEnd,
            inputsHash,
            codeVersion: codeVersion(),
            status: "completed",
          },
        });

        return inserted;
      });

      return {
        runId: run.id,
        productLine: input.productLine,
        period: { start: input.periodStart, end: input.periodEnd },
        frequency: result.frequency,
        severity: result.severity,
        portfolioPurePremium: result.portfolioPurePremium,
        blendedPremium: result.blendedPremium,
        codeVersion: codeVersion(),
        inputsHash,
      };
    }),

  /**
   * Run IBNR (chain-ladder or BF).
   * Persisted to act_ibnr_runs with outbox event in same transaction.
   */
  runIbnr: adminProcedure
    .input(ibnrInput)
    .mutation(async ({ input }) => {
      const db = requireDb(await getDb());

      const [lineRow] = await db
        .select({ id: actProductLines.id })
        .from(actProductLines)
        .where(eq(actProductLines.code, input.productLine as never))
        .limit(1);
      const productLineId = lineRow?.id ?? null;

      const result = await runIbnr({
        productLine: input.productLine,
        valuationDate: input.valuationDate,
        method: input.method,
        triangleType: input.triangleType,
        expectedLossRatio: input.expectedLossRatio,
        earnedPremiumByOrigin: input.earnedPremiumByOrigin,
      });

      const inputsHash = result.inputsHash;

      // Persist in transaction + outbox (atomic)
      const run = await db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(actIbnrRuns)
          .values({
            productLineId,
            valuationDate: input.valuationDate,
            method: input.method,
            inputsHash,
            codeVersion: codeVersion(),
            triangleSnapshot: result.triangleSnapshot,
            selectedLdfs: result.selectedLdfs,
            ultimateByOrigin: result.ultimateByOrigin,
            ibnrByOrigin: result.ibnrByOrigin,
            totalIbnr: String(result.totalIbnr),
            totalUltimate: String(result.totalUltimate),
            aprioriElr: input.expectedLossRatio !== undefined
              ? String(input.expectedLossRatio)
              : null,
            bfWeights: result.bfWeights ?? null,
            status: "completed",
          })
          .returning({ id: actIbnrRuns.id });

        await enqueueOutboxEvent(tx, {
          aggregateId: String(inserted.id),
          aggregateType: "actuarial.ibnr_run",
          eventType: "actuarial.run_completed",
          topic: "actuarial.run_completed",
          payload: {
            runId: inserted.id,
            runType: "ibnr",
            productLine: input.productLine,
            valuationDate: input.valuationDate,
            method: input.method,
            inputsHash,
            codeVersion: codeVersion(),
            status: "completed",
          },
        });

        return inserted;
      });

      return {
        runId: run.id,
        productLine: input.productLine,
        valuationDate: input.valuationDate,
        method: input.method,
        inputsHash,
        totalIbnr: result.totalIbnr,
        totalUltimate: result.totalUltimate,
        ultimateByOrigin: result.ultimateByOrigin,
        ibnrByOrigin: result.ibnrByOrigin,
        selectedLdfs: result.selectedLdfs,
        triangleSnapshot: result.triangleSnapshot,
        codeVersion: codeVersion(),
      };
    }),

  /** Health probe for the actuarial methods service. */
  health: adminProcedure.query(async () => {
    return actuarialMethodsHealth();
  }),
});
