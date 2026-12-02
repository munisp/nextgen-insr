/**
 * partnerStp.ts — §13 Clause-14 Machinery Router (2026-12-02 W14)
 *
 * recordCapture: store required capture fields at point of sale.
 *   Bind-blocking validation: capture_complete required before bind.
 * getMonthlyReport: STP rate + capture failures per partner, by month.
 * getCaptureFailureAudit: 50 random policies/month sampling.
 * getPartnerLadder: current consequence-ladder state.
 * runMonthlyStpJob: admin-only, computes STP rates and applies ladder.
 *
 * Design choices:
 *   - NIN/BVN stored as TOKEN REF ONLY — never raw PII (NDPR compliance).
 *   - Consequence ladder thresholds: 60% → remediation, 40% → cut_25,
 *     85% → bonus_2pp.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, and, gte, lte, count, sql, desc } from "drizzle-orm";

import { router, protectedProcedure, adminProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { claims, policies } from "../../drizzle/schema";
import { policyCaptures, partnerStpMonthly, partnerStpLadder } from "../../drizzle/schema.w14";

const recordCaptureInput = z.object({
  // At least one of policyId or quoteId must be provided.
  policyId: z.number().int().positive().optional(),
  quoteId: z.number().int().positive().optional(),
  verifiedMobile: z.string().min(10).max(20).optional(),
  ninBvnTokenRef: z.string().max(256).optional(),
  imeiSerial: z.string().max(64).optional(),
  itemPhotoRef: z.string().max(512).optional(),
  geoLat: z.number().min(-90).max(90).optional(),
  geoLng: z.number().min(-180).max(180).optional(),
  capturedAt: z.string().datetime().optional(),
  agentTerminalId: z.string().max(64).optional(),
  captureComplete: z.boolean(),
});

export const partnerStpRouter = router({
  recordCapture: protectedProcedure
    .input(recordCaptureInput)
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      if (!input.policyId && !input.quoteId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Either policyId or quoteId is required" });
      }
      if (input.policyId) {
        const policyRows = await db.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
        if (policyRows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }

      const captureValues = {
        policyId: input.policyId ?? null,
        quoteId: input.quoteId ?? null,
        verifiedMobile: input.verifiedMobile ?? null,
        ninBvnTokenRef: input.ninBvnTokenRef ?? null,
        imeiSerial: input.imeiSerial ?? null,
        itemPhotoRef: input.itemPhotoRef ?? null,
        geoLat: input.geoLat !== undefined ? String(input.geoLat) : null,
        geoLng: input.geoLng !== undefined ? String(input.geoLng) : null,
        capturedAt: input.capturedAt ? new Date(input.capturedAt) : null,
        agentTerminalId: input.agentTerminalId ?? null,
        captureComplete: input.captureComplete,
      };
      if (input.policyId) {
        await db.insert(policyCaptures).values(captureValues).onConflictDoUpdate({
          target: policyCaptures.policyId,
          set: { ...captureValues, updatedAt: new Date() },
        });
      } else {
        await db.insert(policyCaptures).values(captureValues);
      }

      return { policyId: input.policyId, quoteId: input.quoteId, captureComplete: input.captureComplete, bindBlocked: !input.captureComplete };
    }),

  getMonthlyReport: protectedProcedure
    .input(z.object({ partnerId: z.number().int().positive(), yearMonth: z.string().regex(/^\d{4}-\d{2}$/) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const rows = await db.select().from(partnerStpMonthly).where(and(eq(partnerStpMonthly.partnerId, input.partnerId), eq(partnerStpMonthly.yearMonth, input.yearMonth))).limit(1);
      const row = rows[0];
      if (!row) return { partnerId: input.partnerId, yearMonth: input.yearMonth, available: false };
      return { partnerId: row.partnerId, yearMonth: row.yearMonth, available: true, claimsDecided: row.claimsDecided, claimsPaidWithoutHumanTouch: row.claimsPaidWithoutHumanTouch, stpRatePct: Number(row.stpRatePct), captureFailures: row.captureFailures, captureAccuracyPct: row.captureAccuracyPct !== null ? Number(row.captureAccuracyPct) : null };
    }),

  getCaptureFailureAudit: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive(), yearMonth: z.string().regex(/^\d{4}-\d{2}$/) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const year = Number(input.yearMonth.slice(0, 4));
      const month = Number(input.yearMonth.slice(5, 7));
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0, 23, 59, 59, 999);
      const sample = await db.select({ policyId: policies.id, policyNumber: policies.policyNumber, captureComplete: policyCaptures.captureComplete, verifiedMobile: policyCaptures.verifiedMobile, imeiSerial: policyCaptures.imeiSerial, itemPhotoRef: policyCaptures.itemPhotoRef, geoLat: policyCaptures.geoLat, geoLng: policyCaptures.geoLng }).from(policies).leftJoin(policyCaptures, eq(policies.id, policyCaptures.policyId)).where(and(gte(policies.createdAt, start), lte(policies.createdAt, end))).orderBy(sql`RANDOM()`).limit(50);
      const withCapture = sample.filter(s => s.captureComplete === true).length;
      const accuracyPct = sample.length > 0 ? Math.round((withCapture / sample.length) * 10000) / 100 : 0;
      return { partnerId: input.partnerId, yearMonth: input.yearMonth, sampleSize: sample.length, captureCompleteCount: withCapture, accuracyPct, policies: sample };
    }),

  getPartnerLadder: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const rows = await db.select().from(partnerStpLadder).where(eq(partnerStpLadder.partnerId, input.partnerId)).limit(1);
      const row = rows[0];
      if (!row) return { partnerId: input.partnerId, stpRate2mAvg: null, commissionAdjustment: "none", bindingSuspended: false };
      return { partnerId: row.partnerId, stpRate2mAvg: row.stpRate2mAvg !== null ? Number(row.stpRate2mAvg) : null, commissionAdjustment: row.commissionAdjustment, bindingSuspended: row.bindingSuspended };
    }),

  runMonthlyStpJob: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive(), yearMonth: z.string().regex(/^\d{4}-\d{2}$/) }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const year = Number(input.yearMonth.slice(0, 4));
      const month = Number(input.yearMonth.slice(5, 7));
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0, 23, 59, 59, 999);

      const decidedResult = await db.select({ count: count() }).from(claims).where(and(gte(claims.reportedDate, start), lte(claims.reportedDate, end)));
      const claimsDecided = Number(decidedResult[0]?.count ?? 0);

      // 2026-12-02 W14: "without human touch" is approximated as settlement
      // within 48 hours of reportedDate. A production implementation should
      // join against a workflow_events table to detect human intervention.
      const stpResult = await db.select({ count: count() }).from(claims).where(and(gte(claims.settlementDate, start), lte(claims.settlementDate, end), eq(claims.status, "paid"), sql`${claims.settlementDate} - ${claims.reportedDate} <= INTERVAL '48 hours'`));
      const claimsPaidWithoutHumanTouch = Number(stpResult[0]?.count ?? 0);

      const stpRatePct = claimsDecided > 0 ? Math.round((claimsPaidWithoutHumanTouch / claimsDecided) * 10000) / 100 : 0;

      const captureFailResult = await db.select({ count: count() }).from(policies).leftJoin(policyCaptures, eq(policies.id, policyCaptures.policyId)).where(and(gte(policies.createdAt, start), lte(policies.createdAt, end), sql`(${policyCaptures.captureComplete} IS NULL OR ${policyCaptures.captureComplete} = FALSE)`));
      const captureFailures = Number(captureFailResult[0]?.count ?? 0);

      await db.insert(partnerStpMonthly).values({
        partnerId: input.partnerId, yearMonth: input.yearMonth, claimsDecided, claimsPaidWithoutHumanTouch,
        stpRatePct: String(stpRatePct), captureFailures, captureAccuracyPct: null,
      }).onConflictDoUpdate({
        target: [partnerStpMonthly.partnerId, partnerStpMonthly.yearMonth],
        set: { claimsDecided, claimsPaidWithoutHumanTouch, stpRatePct: String(stpRatePct), captureFailures, captureAccuracyPct: null },
      });

      const prevMonths = await db.select().from(partnerStpMonthly).where(eq(partnerStpMonthly.partnerId, input.partnerId)).orderBy(desc(partnerStpMonthly.yearMonth)).limit(2);
      const avgStp = prevMonths.length > 0 ? prevMonths.reduce((s, m) => s + Number(m.stpRatePct), 0) / prevMonths.length : stpRatePct;

      let commissionAdjustment: "none" | "remediation" | "cut_25" | "bonus_2pp" = "none";
      let bindingSuspended = false;
      if (avgStp < 40) commissionAdjustment = "cut_25";
      else if (avgStp < 60) commissionAdjustment = "remediation";
      else if (avgStp >= 85) commissionAdjustment = "bonus_2pp";

      const totalPoliciesResult = await db.select({ count: count() }).from(policies).where(and(gte(policies.createdAt, start), lte(policies.createdAt, end)));
      const totalPolicies = Number(totalPoliciesResult[0]?.count ?? 0);
      if (totalPolicies > 0 && (captureFailures / totalPolicies) > 0.05) bindingSuspended = true;

      await db.insert(partnerStpLadder).values({
        partnerId: input.partnerId, stpRate2mAvg: String(Math.round(avgStp * 100) / 100), commissionAdjustment, bindingSuspended,
      }).onConflictDoUpdate({
        target: partnerStpLadder.partnerId,
        set: { stpRate2mAvg: String(Math.round(avgStp * 100) / 100), commissionAdjustment, bindingSuspended, updatedAt: new Date() },
      });

      return { partnerId: input.partnerId, yearMonth: input.yearMonth, claimsDecided, claimsPaidWithoutHumanTouch, stpRatePct, captureFailures, commissionAdjustment, bindingSuspended };
    }),
});
