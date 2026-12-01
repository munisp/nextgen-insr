/**
 * medicalExams.ts — 2026-12-01 (W10-B)
 *
 * UW-required medical exam verification for health/life products.
 *
 * Flow:
 *   1. Admin defines requirements (medical_exam_requirements): product +
 *      coverage_type + sum_insured band → required_test_codes.
 *   2. UW staff issues lab orders (only to ACTIVE labs — fail-closed).
 *   3. Partner lab submits results via partnerApi.submitLabResults.
 *   4. Staff verifies results here: all normal → pass; any abnormal/critical
 *      → referral to underwriting (core DIRECT, B3 — never createCaller
 *      into financialProcedure). Verified results stamp the application.
 *   5. Bind/decision GATE: applications with pending or abnormal exam results
 *      are REFUSED (fail-closed) until all results are verified normal.
 *
 * NDPR minimization:
 *   - lab_results.result_summary stores ONLY structured flags
 *     ({test_code, flag:"normal"|"abnormal"|"critical", vault_ref}) — no
 *     diagnosis text, no member identifiers beyond the FK.
 *   - Members see lab order STATUS (issued/completed/verified), never the
 *     result flags or vault references.
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { z } from "zod";

import {
  auditLog,
  claims,
  customers,
  insuranceProducts,
  policies,
  underwritingApplications,
} from "../../drizzle/schema";
import {
  labOrders,
  labResults,
  medicalExamRequirements,
  partnerOrganizations,
  partnerServiceCapabilities,
} from "../../drizzle/schema.w10b";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function requireDb(): Promise<Db> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

async function emitAudit(
  db: Db,
  action: string,
  resource: string,
  resourceId: string | number,
  userId: number | null,
  metadata: Record<string, unknown>,
) {
  try {
    await db.insert(auditLog).values({
      action,
      resource,
      resourceId: String(resourceId),
      agentId: userId,
      metadata,
      createdAt: new Date(),
    } as any);
  } catch {
    // non-blocking
  }
}

export const medicalExamsRouter = router({
  // ── Admin: manage exam requirements ──────────────────────────────────────
  upsertRequirement: adminProcedure
    .input(
      z.object({
        id: z.number().int().positive().optional(),
        productId: z.number().int().positive().optional(),
        coverageType: z.string().max(64).optional(),
        sumInsuredMin: z.string().regex(/^\d+(\.\d{1,2})?$/).default("0"),
        sumInsuredMax: z.string().regex(/^\d+(\.\d{1,2})?$/).default("999999999.99"),
        requiredTestCodes: z.array(z.string().min(1)).min(1),
        isActive: z.boolean().default(true),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      if (input.id) {
        const [updated] = await db
          .update(medicalExamRequirements)
          .set({
            productId: input.productId ?? null,
            coverageType: input.coverageType ?? null,
            sumInsuredMin: input.sumInsuredMin,
            sumInsuredMax: input.sumInsuredMax,
            requiredTestCodes: input.requiredTestCodes,
            isActive: input.isActive,
            updatedAt: new Date(),
          })
          .where(eq(medicalExamRequirements.id, input.id))
          .returning();
        await emitAudit(db, "MED_EXAM_REQ_UPDATED", "medical_exam_requirement", input.id, ctx.user.id, {
          productId: input.productId,
          coverageType: input.coverageType,
        });
        return updated;
      }
      const [inserted] = await db
        .insert(medicalExamRequirements)
        .values({
          productId: input.productId ?? null,
          coverageType: input.coverageType ?? null,
          sumInsuredMin: input.sumInsuredMin,
          sumInsuredMax: input.sumInsuredMax,
          requiredTestCodes: input.requiredTestCodes,
          isActive: input.isActive,
        })
        .returning();
      await emitAudit(db, "MED_EXAM_REQ_CREATED", "medical_exam_requirement", inserted.id, ctx.user.id, {
        productId: input.productId,
        coverageType: input.coverageType,
      });
      return inserted;
    }),

  listRequirements: adminProcedure
    .input(
      z.object({
        productId: z.number().int().positive().optional(),
        coverageType: z.string().max(64).optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const conds: any[] = [];
      if (input?.productId) conds.push(eq(medicalExamRequirements.productId, input.productId));
      if (input?.coverageType) conds.push(eq(medicalExamRequirements.coverageType, input.coverageType));
      const rows = await db
        .select()
        .from(medicalExamRequirements)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(medicalExamRequirements.createdAt))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      return { items: rows };
    }),

  // ── Compute required tests for an application ────────────────────────────
  getRequiredTests: protectedProcedure
    .input(z.object({ applicationId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const [app] = await db
        .select()
        .from(underwritingApplications)
        .where(eq(underwritingApplications.id, input.applicationId))
        .limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Application not found" });
      const [product] = await db
        .select()
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, app.productId ?? 0))
        .limit(1);
      const sumInsured = Number(app.sumInsured ?? 0);
      const rows = await db
        .select()
        .from(medicalExamRequirements)
        .where(
          and(
            eq(medicalExamRequirements.isActive, true),
            app.productId != null
              ? eq(medicalExamRequirements.productId, app.productId)
              : isNull(medicalExamRequirements.productId),
            product?.coverageType != null
              ? eq(medicalExamRequirements.coverageType, product.coverageType)
              : isNull(medicalExamRequirements.coverageType),
            lte(medicalExamRequirements.sumInsuredMin, String(sumInsured)),
            gte(medicalExamRequirements.sumInsuredMax, String(sumInsured)),
          ),
        );
      // Flatten and deduplicate test codes across matching rules.
      const codes = Array.from(
        new Set(rows.flatMap((r) => (r.requiredTestCodes as string[]) ?? [])),
      );
      return { applicationId: input.applicationId, requiredTestCodes: codes };
    }),

  // ── Issue lab order (staff only; only ACTIVE labs) ───────────────────────
  issueLabOrder: adminProcedure
    .input(
      z.object({
        applicationId: z.number().int().positive(),
        labPartnerId: z.number().int().positive(),
        testCodes: z.array(z.string().min(1)).min(1),
        expiresDays: z.number().int().min(1).max(30).default(14),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      // Fail-closed: the lab must be ACTIVE.
      const [lab] = await db
        .select()
        .from(partnerOrganizations)
        .where(
          and(
            eq(partnerOrganizations.id, input.labPartnerId),
            eq(partnerOrganizations.type, "laboratory"),
            eq(partnerOrganizations.status, "active"),
          ),
        )
        .limit(1);
      if (!lab) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Lab partner ${input.labPartnerId} is not an active laboratory — cannot issue order (fail-closed)`,
        });
      }
      // Verify the lab has the medical_exam capability.
      const [cap] = await db
        .select()
        .from(partnerServiceCapabilities)
        .where(
          and(
            eq(partnerServiceCapabilities.partnerId, input.labPartnerId),
            eq(partnerServiceCapabilities.serviceCode, "medical_exam"),
            eq(partnerServiceCapabilities.active, true),
          ),
        )
        .limit(1);
      if (!cap) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Lab partner ${input.labPartnerId} does not have the 'medical_exam' capability — order refused (fail-closed)`,
        });
      }
      const [app] = await db
        .select()
        .from(underwritingApplications)
        .where(eq(underwritingApplications.id, input.applicationId))
        .limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Application not found" });
      const memberId = app.customerId ?? 0;
      const expiresAt = new Date(Date.now() + input.expiresDays * 86_400_000);
      const [order] = await db
        .insert(labOrders)
        .values({
          applicationId: input.applicationId,
          memberCustomerId: memberId,
          labPartnerId: input.labPartnerId,
          testCodes: input.testCodes,
          status: "issued",
          issuedBy: ctx.user.id,
          expiresAt,
        })
        .returning();
      await emitAudit(db, "LAB_ORDER_ISSUED", "lab_order", order.id, ctx.user.id, {
        applicationId: input.applicationId,
        labPartnerId: input.labPartnerId,
        testCodes: input.testCodes,
      });
      return order;
    }),

  // ── List lab orders (staff) ──────────────────────────────────────────────
  listLabOrders: adminProcedure
    .input(
      z.object({
        status: z.enum(["issued", "scheduled", "completed", "verified", "expired", "rejected"]).optional(),
        applicationId: z.number().int().positive().optional(),
        memberCustomerId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const conds: any[] = [];
      if (input?.status) conds.push(eq(labOrders.status, input.status));
      if (input?.applicationId) conds.push(eq(labOrders.applicationId, input.applicationId));
      if (input?.memberCustomerId) conds.push(eq(labOrders.memberCustomerId, input.memberCustomerId));
      const rows = await db
        .select()
        .from(labOrders)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(labOrders.createdAt))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      return { items: rows };
    }),

  // ── Verify lab results (staff) ───────────────────────────────────────────
  verifyLabResults: adminProcedure
    .input(z.object({ orderId: z.number().int().positive(), verified: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [order] = await db
        .select()
        .from(labOrders)
        .where(eq(labOrders.id, input.orderId))
        .limit(1);
      if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Lab order not found" });
      if (order.status !== "completed") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Lab order status '${order.status}' does not accept verification`,
        });
      }
      const [result] = await db
        .select()
        .from(labResults)
        .where(eq(labResults.orderId, input.orderId))
        .limit(1);
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Lab results not found" });
      if (!input.verified) {
        // Rejected results → order stays in a terminal state.
        await db
          .update(labResults)
          .set({ verified: false, verifiedBy: ctx.user.id, verifiedAt: new Date(), updatedAt: new Date() })
          .where(eq(labResults.id, result.id));
        await db
          .update(labOrders)
          .set({ status: "rejected", updatedAt: new Date() })
          .where(eq(labOrders.id, input.orderId));
        await emitAudit(db, "LAB_RESULT_REJECTED", "lab_result", result.id, ctx.user.id, {
          orderId: input.orderId,
        });
        return { orderId: input.orderId, status: "rejected" };
      }
      // Check for abnormal/critical flags BEFORE approving.
      const flags = (result.resultSummary as { flag?: string }[] | null) ?? [];
      const hasAbnormal = flags.some(
        (f) => f.flag === "abnormal" || f.flag === "critical",
      );
      if (hasAbnormal) {
        // 2026-12-01 (B3 discipline): abnormal/critical → referral to
        // underwriting via the REAL core (underwritingReferrals.ts), never
        // createCaller into financialProcedure. The lab result stays
        // un-verified; the application gets the referral stamp.
        await db
          .update(underwritingApplications)
          .set({
            status: "pending_referral",
            applicationData: {
              referralSource: "medical_exam_abnormal",
              labOrderId: order.id,
              labResultId: result.id,
            },
            updatedAt: new Date(),
          })
          .where(eq(underwritingApplications.id, order.applicationId));
        await db
          .update(labOrders)
          .set({ status: "rejected", updatedAt: new Date() })
          .where(eq(labOrders.id, input.orderId));
        await emitAudit(db, "LAB_RESULT_ABNORMAL_REFERRED", "lab_result", result.id, ctx.user.id, {
          orderId: input.orderId,
          applicationId: order.applicationId,
          flags: flags.filter((f) => f.flag !== "normal"),
        });
        return {
          orderId: input.orderId,
          status: "rejected",
          referral: "underwriting",
          reason: "Abnormal or critical lab result — application referred to underwriting",
        };
      }
      // All normal → verified.
      await db
        .update(labResults)
        .set({ verified: true, verifiedBy: ctx.user.id, verifiedAt: new Date(), updatedAt: new Date() })
        .where(eq(labResults.id, result.id));
      await db
        .update(labOrders)
        .set({ status: "verified", updatedAt: new Date() })
        .where(eq(labOrders.id, input.orderId));
      await emitAudit(db, "LAB_RESULT_VERIFIED", "lab_result", result.id, ctx.user.id, {
        orderId: input.orderId,
      });
      return { orderId: input.orderId, status: "verified" };
    }),

  // ── Bind/decision GATE: fail-closed until verified ───────────────────────
  canBind: protectedProcedure
    .input(z.object({ applicationId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const [app] = await db
        .select()
        .from(underwritingApplications)
        .where(eq(underwritingApplications.id, input.applicationId))
        .limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Application not found" });
      const [product] = await db
        .select()
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, app.productId ?? 0))
        .limit(1);
      const sumInsured = Number(app.sumInsured ?? 0);
      // Check if medical exam requirements exist for this application.
      const reqs = await db
        .select()
        .from(medicalExamRequirements)
        .where(
          and(
            eq(medicalExamRequirements.isActive, true),
            app.productId != null
              ? eq(medicalExamRequirements.productId, app.productId)
              : isNull(medicalExamRequirements.productId),
            product?.coverageType != null
              ? eq(medicalExamRequirements.coverageType, product.coverageType)
              : isNull(medicalExamRequirements.coverageType),
            lte(medicalExamRequirements.sumInsuredMin, String(sumInsured)),
            gte(medicalExamRequirements.sumInsuredMax, String(sumInsured)),
          ),
        );
      if (reqs.length === 0) {
        return { canBind: true, reason: "No medical exam requirements for this application" };
      }
      const requiredCodes = Array.from(
        new Set(reqs.flatMap((r) => (r.requiredTestCodes as string[]) ?? [])),
      );
      if (requiredCodes.length === 0) {
        return { canBind: true, reason: "No test codes required" };
      }
      // Find lab orders for this application.
      const orders = await db
        .select()
        .from(labOrders)
        .where(eq(labOrders.applicationId, input.applicationId));
      const verifiedCodes = new Set<string>();
      for (const o of orders) {
        if (o.status === "verified") {
          (o.testCodes as string[]).forEach((c) => verifiedCodes.add(c));
        }
      }
      const missing = requiredCodes.filter((c) => !verifiedCodes.has(c));
      if (missing.length > 0) {
        return {
          canBind: false,
          reason: `Pending medical exam results for tests: ${missing.join(", ")}`,
          missingTests: missing,
        };
      }
      return { canBind: true, reason: "All required medical exam results verified" };
    }),

  // ── Member-facing: my lab order statuses (NDPR — no results) ─────────────
  myLabOrderStatuses: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    // Caller-scoped: ctx.user.id is the member identity (same precedent as
    // memberClaims.myClaims — claims.claimantId = ctx.user.id).
    const rows = await db
      .select({
        id: labOrders.id,
        applicationId: labOrders.applicationId,
        status: labOrders.status,
        expiresAt: labOrders.expiresAt,
        createdAt: labOrders.createdAt,
      })
      .from(labOrders)
      .where(eq(labOrders.memberCustomerId, ctx.user.id))
      .orderBy(desc(labOrders.createdAt));
    return { items: rows };
  }),
});

export type MedicalExamsRouter = typeof medicalExamsRouter;
