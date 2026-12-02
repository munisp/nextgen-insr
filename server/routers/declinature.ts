/**
 * declinature.ts — §12 Declinature Taxonomy Router (2026-12-02 W14)
 *
 * codeDecline: two-person rule (>₦100k requires second_coder before customer-visible).
 * getMetrics: D7 + E-share TOGETHER (gaming test).
 * getReconciliation: monthly taxonomy counts must sum to total decisions.
 * getReviewBoardQueue: every F-coded, 10% sample C/D.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, and, gte, lte, count, inArray, isNull } from "drizzle-orm";

import { router, protectedProcedure, adminProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { claims } from "../../drizzle/schema";
import { declinatureCodes, claimDeclines } from "../../drizzle/schema.w14";
import { requiresSecondCoder, validateDeclineCodes, entersD7, D7_DENOMINATOR_FAMILIES, DECLINATURE_FAMILIES } from "../lib/declinatureCodes";
import { nairaToKobo } from "../lib/moneyKobo";

const codeDeclineInput = z.object({
  claimId: z.number().int().positive(),
  primaryCode: z.string().min(1).max(8),
  secondaryCode1: z.string().min(1).max(8).optional(),
  secondaryCode2: z.string().min(1).max(8).optional(),
  amountNaira: z.string().regex(/^\d+(\.\d{1,2})?$/),
  secondCoder: z.number().int().positive().optional(),
});

export const declinatureRouter = router({
  codeDecline: protectedProcedure
    .input(codeDeclineInput)
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const userId = ctx.user?.id;
      if (!userId) throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });

      const claimRows = await db.select().from(claims).where(eq(claims.id, input.claimId)).limit(1);
      if (claimRows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      const claim = claimRows[0];
      if (claim.status !== "rejected" && claim.status !== "closed") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Claim must be rejected or closed before coding a decline" });
      }

      const codeRows = await db.select().from(declinatureCodes);
      const validCodes = new Set(codeRows.map(c => c.code));
      const validationErrors = validateDeclineCodes(input.primaryCode, input.secondaryCode1, input.secondaryCode2, validCodes);
      if (validationErrors.length > 0) throw new TRPCError({ code: "BAD_REQUEST", message: validationErrors.join("; ") });

      const amountKobo = nairaToKobo(input.amountNaira);
      const needsSecond = requiresSecondCoder(amountKobo);
      if (needsSecond && !input.secondCoder) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Declines above ₦100,000 require a second coder" });
      }
      if (needsSecond && input.secondCoder === userId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Second coder must be a different person" });
      }

      const customerVisibleAt = needsSecond ? null : new Date();

      await db.insert(claimDeclines).values({
        claimId: input.claimId,
        primaryCode: input.primaryCode,
        secondaryCode1: input.secondaryCode1 ?? null,
        secondaryCode2: input.secondaryCode2 ?? null,
        codedBy: userId,
        secondCoder: input.secondCoder ?? null,
        amountKobo,
        customerVisibleAt,
      }).onConflictDoUpdate({
        target: claimDeclines.claimId,
        set: {
          primaryCode: input.primaryCode,
          secondaryCode1: input.secondaryCode1 ?? null,
          secondaryCode2: input.secondaryCode2 ?? null,
          codedBy: userId,
          secondCoder: input.secondCoder ?? null,
          amountKobo,
          customerVisibleAt,
        },
      });

      return { claimId: input.claimId, primaryCode: input.primaryCode, amountKobo, customerVisible: customerVisibleAt !== null, twoPersonRuleApplied: needsSecond };
    }),

  getMetrics: adminProcedure
    .input(z.object({ yearMonth: z.string().regex(/^\d{4}-\d{2}$/) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const year = Number(input.yearMonth.slice(0, 4));
      const month = Number(input.yearMonth.slice(5, 7));
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0, 23, 59, 59, 999);

      // 2026-12-02 W14: D7 numerator and denominator must use ONE consistent
      // date basis. Spec intent: the reporting period of the DECISION. Since
      // both paid and declined claims have reportedDate, we use that field
      // for both. settlementDate differs from reportedDate (claims can be
      // reported in one month and paid in another), so mixing the two would
      // distort the rate.
      const paidResult = await db.select({ count: count() }).from(claims).where(and(gte(claims.reportedDate, start), lte(claims.reportedDate, end), eq(claims.status, "paid")));
      const paidCount = Number(paidResult[0]?.count ?? 0);

      const d7DeclineResult = await db.select({ count: count() }).from(claimDeclines).innerJoin(claims, eq(claimDeclines.claimId, claims.id)).innerJoin(declinatureCodes, eq(claimDeclines.primaryCode, declinatureCodes.code)).where(and(gte(claims.reportedDate, start), lte(claims.reportedDate, end), inArray(declinatureCodes.family, D7_DENOMINATOR_FAMILIES as readonly ("C" | "D" | "E" | "F" | "L" | "U")[])));
      const d7DeclineCount = Number(d7DeclineResult[0]?.count ?? 0);

      const eShareResult = await db.select({ count: count() }).from(claimDeclines).innerJoin(claims, eq(claimDeclines.claimId, claims.id)).innerJoin(declinatureCodes, eq(claimDeclines.primaryCode, declinatureCodes.code)).where(and(gte(claims.reportedDate, start), lte(claims.reportedDate, end), eq(declinatureCodes.family, "E")));
      const eShareCount = Number(eShareResult[0]?.count ?? 0);

      const denominator = paidCount + d7DeclineCount;
      const d7Rate = denominator > 0 ? Math.round((paidCount / denominator) * 10000) / 100 : null;
      const totalDecisions = paidCount + d7DeclineCount + eShareCount;
      const eSharePct = totalDecisions > 0 ? Math.round((eShareCount / totalDecisions) * 10000) / 100 : null;

      return { yearMonth: input.yearMonth, paidCount, d7DenominatorDeclines: d7DeclineCount, eShareCount, d7ValidClaimsPaidRate: d7Rate, eSharePercentage: eSharePct, gamingTest: { interpretation: "If D7 improves while E-share rises, the company is not paying better — it is asking for more paper. Both numbers are published together for that reason." } };
    }),

  getReconciliation: adminProcedure
    .input(z.object({ yearMonth: z.string().regex(/^\d{4}-\d{2}$/) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
      const year = Number(input.yearMonth.slice(0, 4));
      const month = Number(input.yearMonth.slice(5, 7));
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0, 23, 59, 59, 999);

      const totalDecisionsResult = await db.select({ count: count() }).from(claims).where(and(gte(claims.reportedDate, start), lte(claims.reportedDate, end), inArray(claims.status, ["rejected", "closed"])));
      const totalDecisions = Number(totalDecisionsResult[0]?.count ?? 0);

      const familyCounts = await db.select({ family: declinatureCodes.family, count: count() }).from(claimDeclines).innerJoin(claims, eq(claimDeclines.claimId, claims.id)).innerJoin(declinatureCodes, eq(claimDeclines.primaryCode, declinatureCodes.code)).where(and(gte(claims.reportedDate, start), lte(claims.reportedDate, end))).groupBy(declinatureCodes.family);

      const codedTotal = familyCounts.reduce((sum, f) => sum + Number(f.count), 0);
      const uncodedCount = Math.max(0, totalDecisions - codedTotal);
      const byFamily: Record<string, number> = Object.fromEntries(familyCounts.map(f => [f.family, Number(f.count)]));
      for (const fam of DECLINATURE_FAMILIES) {
        if (!(fam.code in byFamily)) byFamily[fam.code] = 0;
      }

      return { yearMonth: input.yearMonth, totalDecisions, codedTotal, uncodedCount, byFamily, uncodedBucketPublished: uncodedCount > 0, controlFailure: uncodedCount > 0 };
    }),

  getReviewBoardQueue: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Database unavailable" });
    const fraudDeclines = await db.select({ claimId: claimDeclines.claimId, primaryCode: claimDeclines.primaryCode, amountKobo: claimDeclines.amountKobo, codedBy: claimDeclines.codedBy, secondCoder: claimDeclines.secondCoder, createdAt: claimDeclines.createdAt }).from(claimDeclines).innerJoin(declinatureCodes, eq(claimDeclines.primaryCode, declinatureCodes.code)).where(eq(declinatureCodes.family, "F")).orderBy(claimDeclines.createdAt);
    const coverageDocDeclines = await db.select({ claimId: claimDeclines.claimId, primaryCode: claimDeclines.primaryCode, amountKobo: claimDeclines.amountKobo, codedBy: claimDeclines.codedBy, secondCoder: claimDeclines.secondCoder, createdAt: claimDeclines.createdAt }).from(claimDeclines).innerJoin(declinatureCodes, eq(claimDeclines.primaryCode, declinatureCodes.code)).where(inArray(declinatureCodes.family, ["C", "D"])).orderBy(claimDeclines.createdAt);
    const sampleCD = coverageDocDeclines.filter((_, i) => i % 10 === 0);
    return { fraudReviewQueue: fraudDeclines, coverageDocSample: sampleCD, totalInQueue: fraudDeclines.length + sampleCD.length };
  }),
});
