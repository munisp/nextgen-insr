import { TRPCError } from "@trpc/server";
import {
  eq,
  desc,
  and,
  sql,
  count,
  sum,
  isNull,
  gte,
  lte,
  or,
  asc,
} from "drizzle-orm";
import { z } from "zod";

import { tenants, auditLog } from "../../drizzle/schema";
import { router, protectedProcedure, adminProcedure } from "../_core/trpc";
import { getDb } from "../db";


export const whiteLabelOnboardingRouter = router({
  // 2026-12-01 (W8-A, T-W7A-3): was `protectedProcedure` — ANY authenticated
  // user could read aggregate white-label application/tenant stats. Promoted
  // to adminProcedure (same W7-A pattern as the 5 conversions below: approve/
  // reject/configure/... in this router family).
  getStats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db)
      return {
        totalApplications: 0,
        pending: 0,
        approved: 0,
        rejected: 0,
        avgOnboardingDays: 0,
      };
    const [total] = await db
      .select({ value: count() })
      .from(tenants)
      .limit(100);
    const [active] = await db
      .select({ value: count() })
      .from(tenants)
      .where(eq(tenants.status, "active"))
      .limit(100);
    const [trial] = await db
      .select({ value: count() })
      .from(tenants)
      .where(eq(tenants.status, "trial"))
      .limit(100);
    return {
      totalApplications: Number(total.value),
      pending: Number(trial.value),
      approved: Number(active.value),
      rejected: 0,
      avgOnboardingDays: 3,
    };
  }),
  // 2026-12-01 (W8-A, T-W7A-3): was `protectedProcedure` — ANY authenticated
  // user could enumerate white-label tenant applications. Promoted to
  // adminProcedure (read-only, but tenant application data is ops-internal).
  listApplications: adminProcedure
    .input(
      z
        .object({
          status: z.string().optional(),
          limit: z.number().default(20),
        })
        .optional()
    )
    .query(async ({ input }) => {
      try {
        const db = await getDb();
        if (!db) return { applications: [], total: 0 };
        const rows = await db
          .select()
          .from(tenants)
          .orderBy(desc(tenants.createdAt))
          .limit(input?.limit ?? 20);
        return { applications: rows, total: rows.length };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  submitApplication: protectedProcedure
    .input(
      z.object({
        companyName: z.string(),
        slug: z.string(),
        contactEmail: z.string(),
        contactPhone: z.string().optional(),
        country: z.string().default("NGA"),
        currency: z.string().default("NGN"),
      })
    )
    .mutation(async ({ input }) => {
      try {
        const db = await getDb();
        if (!db) throw new Error("DB not available");
        const [tenant] = await db
          .insert(tenants)
          .values({
            name: input.companyName,
            slug: input.slug,
            contactEmail: input.contactEmail,
            contactPhone: input.contactPhone,
            country: input.country,
            currency: input.currency,
            status: "trial",
          })
          .returning();
        await db.insert(auditLog).values({
          action: "whitelabel_application_submitted",
          resource: "tenants",
          resourceId: String(tenant.id),
          status: "success",
          metadata: { companyName: input.companyName, slug: input.slug },
        });
        return { success: true, tenant };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  getApplication: protectedProcedure
    .input(z.object({ tenantId: z.number() }))
    .query(async ({ input }) => {
      try {
        const db = await getDb();
        if (!db) throw new Error("Database connection unavailable");
        const rows = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, input.tenantId))
          .limit(1);
        return rows.length > 0 ? rows[0] : null;
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  // 2026-12-01 (W7-A): was `protectedProcedure` — ANY authenticated user
  // could activate a white-label tenant (twin of the whiteLabelApproval.ts:75
  // privilege defect, audit P0 #3). Now staff-gated (admin + Permify).
  approveApplication: adminProcedure
    .input(z.object({ tenantId: z.number(), notes: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      try {
        const db = await getDb();
        if (!db) throw new Error("DB not available");
        const [updated] = await db
          .update(tenants)
          .set({ status: "active", updatedAt: new Date() })
          .where(eq(tenants.id, input.tenantId))
          .returning();
        await db.insert(auditLog).values({
          action: "whitelabel_approved",
          resource: "tenants",
          resourceId: String(input.tenantId),
          status: "success",
          // 2026-12-01 (W7-A): record the approving staff identity.
          metadata: {
            notes: input.notes,
            approvedByUserId: ctx.user.id,
            approvedByEmail: ctx.user.email ?? null,
          },
        });
        return { success: true, tenant: updated };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
});
