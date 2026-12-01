// @ts-check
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

import { tenants, auditLog, systemConfig } from "../../drizzle/schema";
import { adminProcedure, router, protectedProcedure } from "../_core/trpc";
import { getDb } from "../db";


export const whiteLabelBrandingRouter = router({
  // ── 2026-12-01 (W8-C fix1, T-W8A-BRANDING sweep) ──
  // getStats    → adminProcedure  (aggregate counts = ops-internal)
  // listBrands  → adminProcedure  (all-tenant enumeration = ops-internal)
  // getBranding → protectedProcedure  (branding is public-per-tenant:
  //   colours/logo/appName/domain are what the login page renders; a
  //   member reading another tenant's branding learns nothing sensitive)
  // updateBranding → protectedProcedure + caller-tenant scoping
  //   (derive tenant from ctx.user.tenantId; reject if caller has no
  //   tenant or if input.tenantId is mismatched — fail-closed.)
  // ───────────────────────────────────────────────────

  // 2026-12-01 (W8-C item 4, T-W8A-BRANDING): was `protectedProcedure` —
  // ANY authenticated user could read aggregate tenant-branding stats
  // (brand counts expose the white-label customer book). Promoted to
  // adminProcedure (same W7-A/W8-A whiteLabel gating pattern).
  getStats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return { totalBrands: 0, activeBrands: 0, customDomains: 0 };
    const [total] = await db
      .select({ value: count() })
      .from(tenants)
      .limit(100);
    return {
      totalBrands: Number(total.value),
      activeBrands: Number(total.value),
      customDomains: 0,
    };
  }),
  // 2026-12-01 (W8-C fix1): kept protectedProcedure — branding data
  // (colours, logo, appName, domain) is public-per-tenant (it is what
  // the login page renders). Cross-tenant read is intentional and safe.
  getBranding: protectedProcedure
    .input(z.object({ tenantId: z.number() }))
    .query(async ({ input }) => {
      try {
        const db = await getDb();
        if (!db) throw new Error("Database connection unavailable");
        const rows = await db
          .select()
          .from(systemConfig)
          .where(eq(systemConfig.key, "branding_" + input.tenantId))
          .limit(1);
        if (rows.length > 0 && rows[0].value)
          return JSON.parse(String(rows[0].value));
        return {
          primaryColor: "#1a56db",
          secondaryColor: "#6b7280",
          logo: null,
          appName: "InsurePortal",
          domain: null,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  // 2026-12-01 (W8-C fix1): was `protectedProcedure` with arbitrary
  // tenantId — ANY authenticated user could deface any tenant's branding.
  // Now caller-tenant scoped: the write target is ALWAYS the caller's own
  // tenant (ctx.user.tenantId). If the caller has no tenant, or if the
  // input tenantId is explicitly mismatched, fail-closed with FORBIDDEN.
  // The input tenantId is accepted only for validation parity (client
  // may pass it; server ignores it for the actual write).
  updateBranding: protectedProcedure
    .input(
      z.object({
        tenantId: z.number(),
        primaryColor: z.string().optional(),
        secondaryColor: z.string().optional(),
        logo: z.string().optional(),
        appName: z.string().optional(),
        domain: z.string().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const callerTenantId = ctx.user.tenantId;
        if (callerTenantId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Branding updates require a tenant affiliation. (2026-12-01)",
          });
        }
        // fail-closed: explicit mismatch is treated as a cross-tenant
        // write attempt — rejected even though the server ignores the
        // input tenantId for the actual write.
        if (input.tenantId !== callerTenantId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Cross-tenant branding updates are not permitted. (2026-12-01)",
          });
        }
        const db = await getDb();
        if (!db) throw new Error("DB not available");
        const { tenantId: _ignored, ...branding } = input;
        await db
          .insert(systemConfig)
          .values({
            key: "branding_" + callerTenantId,
            value: JSON.stringify({
              ...branding,
              updatedAt: new Date().toISOString(),
            }),
          })
          .onConflictDoUpdate({
            target: systemConfig.key,
            set: {
              value: JSON.stringify({
                ...branding,
                updatedAt: new Date().toISOString(),
              }),
              updatedAt: new Date(),
            },
          });
        await db.insert(auditLog).values({
          action: "branding_updated",
          resource: "tenants",
          resourceId: String(callerTenantId),
          status: "success",
          metadata: {
            ...branding,
            updatedByUserId: ctx.user.id,
            updatedByEmail: ctx.user.email ?? null,
          },
        });
        return { success: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  // 2026-12-01 (W8-C fix1): was `protectedProcedure` — ANY authenticated
  // user could enumerate all tenants (tenant list = ops-internal). Promoted
  // to adminProcedure (same W7-A/W8-A whiteLabel gating pattern).
  listBrands: adminProcedure
    .input(z.object({ limit: z.number().default(20) }).optional())
    .query(async ({ input }) => {
      try {
        const db = await getDb();
        if (!db) return { brands: [], total: 0 };
        const rows = await db
          .select()
          .from(tenants)
          .orderBy(desc(tenants.createdAt))
          .limit(input?.limit ?? 20);
        return {
          brands: rows.map(t => ({
            tenantId: t.id,
            name: t.name,
            status: t.status,
          })),
          total: rows.length,
        };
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
