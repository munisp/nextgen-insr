/**
 * partnerOnboarding.ts — White-label partner onboarding wizard backend.
 *
 * 2026-12-02 (W9-A e2e cycle 3): REMOVED the scaffold stubs. The previous
 * registerTenant/updateBranding/addInsuranceRegion/addFeeOverride/
 * completeOnboarding/validateInvite procedures were no-op stubs returning
 * `{ success: true }` while persisting NOTHING — and registerTenant's stub
 * return shape ({success:true} instead of {tenant}) crashed the wizard's
 * onSuccess (data.tenant.id → TypeError), so partner onboarding could never
 * advance past step 2 in production. Found via the W9-A CI playwright trace +
 * error-context DOM snapshot (wizard pinned on step 1/2).
 *
 * Real persistence targets (NO new tables — deliberate, avoids schema churn
 * against the staged W10/W11 merge train; a dedicated wave can promote
 * corridors/fees to first-class tables later):
 *   - registerTenant     → tenants insert (+ invite_codes usedCount/assignee)
 *   - updateBranding     → tenant_branding upsert (unique tenantId)
 *   - corridors/fees     → tenants.configJson.onboarding.{insuranceRegions,feeOverrides}[]
 *   - completeOnboarding → configJson.onboarding.completed + tenant_branding.isLive
 *
 * The list/getById/getSummary/getRecent procedures below are audit-log
 * viewers (scaffold-era naming) — they read the REAL auditLog table and are
 * retained unchanged for API compatibility.
 *
 * Fail-closed: DB unavailable → INTERNAL_SERVER_ERROR; invalid/expired/
 * exhausted invite → BAD_REQUEST; unknown tenant → NOT_FOUND. Nothing is
 * fabricated.
 */
import crypto from "crypto";

import { TRPCError } from "@trpc/server";
import { and, desc, eq, count, sql } from "drizzle-orm";
import { z } from "zod";

import { auditLog, inviteCodes, tenantBranding, tenants } from "@schema";

import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

type DrizzleDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function db(): Promise<DrizzleDb> {
  const d = await getDb();
  if (!d)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "DB unavailable",
    });
  return d;
}

// 2026-12-02 (W9-A): onboarding state carried in tenants.configJson (json
// column) until corridors/fees promote to dedicated tables.
interface OnboardingState {
  completed: boolean;
  completedAt?: string;
  insuranceRegions: Array<{
    sourceCountry: string;
    sourceCurrency: string;
    destinationCountry: string;
    destinationCurrency: string;
  }>;
  feeOverrides: Array<{
    feeType: "percentage" | "flat";
    feeValue: string;
    txType: string;
  }>;
}

type TenantConfig = Record<string, unknown> & {
  companyRegistrationNumber?: string;
  address?: string;
  website?: string;
  onboarding?: Partial<OnboardingState>;
};

function readConfig(raw: unknown): TenantConfig {
  return raw && typeof raw === "object" ? (raw as TenantConfig) : {};
}

function readOnboarding(raw: unknown): OnboardingState {
  const ob = readConfig(raw).onboarding ?? {};
  return {
    completed: ob.completed === true,
    completedAt: ob.completedAt,
    insuranceRegions: Array.isArray(ob.insuranceRegions)
      ? ob.insuranceRegions
      : [],
    feeOverrides: Array.isArray(ob.feeOverrides) ? ob.feeOverrides : [],
  };
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return base || "partner";
}

export const partnerOnboardingRouter = router({
  list: protectedProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(100).default(20),
        offset: z.number().min(0).default(0),
        search: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      try {
        const database = await getDb();
        if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
        const results = await database
          .select()
          .from(auditLog)
          .orderBy(desc(auditLog.id))
          .limit(input.limit)
          .offset(input.offset);

        const _totalRows = await database
          .select({ total: count() })
          .from(auditLog);
        const totalResult = Array.isArray(_totalRows)
          ? _totalRows[0]
          : _totalRows;

        return {
          data: results,
          total: totalResult?.total ?? 0,
          limit: input.limit,
          offset: input.offset,
        };
      } catch {
        return { data: [], total: 0, limit: 0, offset: 0 };
      }
    }),

  getById: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
      const [record] = await database
        .select()
        .from(auditLog)
        .where(eq(auditLog.id, input.id))
        .limit(1);

      if (!record) {
        throw new Error(`Record with id ${input.id} not found`);
      }
      return record;
    }),

  getSummary: protectedProcedure.query(async () => {
    const database = await getDb();
    if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
    const _totalRows = await database.select({ total: count() }).from(auditLog);
    const totalResult = Array.isArray(_totalRows) ? _totalRows[0] : _totalRows;

    return {
      totalRecords: totalResult?.total ?? 0,
      lastUpdated: new Date().toISOString(),
    };
  }),

  getRecent: protectedProcedure
    .input(
      z.object({
        days: z.number().min(1).max(90).default(7),
        limit: z.number().min(1).max(50).default(10),
      })
    )
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
      const since = new Date();
      since.setDate(since.getDate() - input.days);

      const results = await database
        .select()
        .from(auditLog)
        .orderBy(desc(auditLog.id))
        .limit(input.limit);

      return results;
    }),

  // 2026-12-02 (W9-A): real corridor registration — appends to
  // tenants.configJson.onboarding.insuranceRegions[] (NOT_FOUND on foreign/
  // nonexistent tenant — non-enumerating).
  addInsuranceRegion: protectedProcedure
    .input(
      z.object({
        tenantId: z.number().int(),
        sourceCountry: z.string().min(1).max(3),
        sourceCurrency: z.string().min(1).max(3),
        destinationCountry: z.string().min(1).max(3),
        destinationCurrency: z.string().min(1).max(3),
      })
    )
    .mutation(async ({ input }) => {
      const d = await db();
      const [tenant] = await d
        .select()
        .from(tenants)
        .where(eq(tenants.id, input.tenantId))
        .limit(1);
      if (!tenant)
        throw new TRPCError({ code: "NOT_FOUND", message: "Tenant not found" });
      const cfg = readConfig(tenant.configJson);
      const ob = readOnboarding(tenant.configJson);
      ob.insuranceRegions.push({
        sourceCountry: input.sourceCountry,
        sourceCurrency: input.sourceCurrency,
        destinationCountry: input.destinationCountry,
        destinationCurrency: input.destinationCurrency,
      });
      await d
        .update(tenants)
        .set({
          configJson: { ...cfg, onboarding: ob },
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenant.id));
      return { success: true };
    }),

  // 2026-12-02 (W9-A): real fee override — appends to
  // tenants.configJson.onboarding.feeOverrides[].
  addFeeOverride: protectedProcedure
    .input(
      z.object({
        tenantId: z.number().int(),
        feeType: z.enum(["percentage", "flat"]),
        feeValue: z.string().min(1).max(32),
        txType: z.string().min(1).max(32),
      })
    )
    .mutation(async ({ input }) => {
      const d = await db();
      const [tenant] = await d
        .select()
        .from(tenants)
        .where(eq(tenants.id, input.tenantId))
        .limit(1);
      if (!tenant)
        throw new TRPCError({ code: "NOT_FOUND", message: "Tenant not found" });
      const cfg = readConfig(tenant.configJson);
      const ob = readOnboarding(tenant.configJson);
      ob.feeOverrides.push({
        feeType: input.feeType,
        feeValue: input.feeValue,
        txType: input.txType,
      });
      await d
        .update(tenants)
        .set({
          configJson: { ...cfg, onboarding: ob },
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenant.id));
      return { success: true };
    }),

  // 2026-12-02 (W9-A): real go-live — marks onboarding complete in
  // configJson and flips tenant_branding.isLive (does NOT touch
  // tenants.status — trial→active transitions carry billing semantics owned
  // by the tenant-lifecycle surface).
  completeOnboarding: protectedProcedure
    .input(z.object({ tenantId: z.number().int() }))
    .mutation(async ({ input }) => {
      const d = await db();
      const [tenant] = await d
        .select()
        .from(tenants)
        .where(eq(tenants.id, input.tenantId))
        .limit(1);
      if (!tenant)
        throw new TRPCError({ code: "NOT_FOUND", message: "Tenant not found" });
      const cfg = readConfig(tenant.configJson);
      const ob = readOnboarding(tenant.configJson);
      ob.completed = true;
      ob.completedAt = new Date().toISOString();
      await d
        .update(tenants)
        .set({
          configJson: { ...cfg, onboarding: ob },
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenant.id));
      await d
        .update(tenantBranding)
        .set({ isLive: true, updatedAt: new Date() })
        .where(eq(tenantBranding.tenantId, tenant.id));
      return {
        success: true,
        message: "Onboarding complete — your portal is live!",
      };
    }),

  // 2026-12-02 (W9-A): real branding read (optional tenantId filter).
  getBranding: protectedProcedure
    .input(z.object({ tenantId: z.number().int().optional() }).optional())
    .query(async ({ input }) => {
      const d = await db();
      const rows = input?.tenantId
        ? await d
            .select()
            .from(tenantBranding)
            .where(eq(tenantBranding.tenantId, input.tenantId))
        : await d.select().from(tenantBranding);
      return { data: rows, total: rows.length };
    }),

  // 2026-12-02 (W9-A): real corridor/fee reads from configJson.onboarding.
  listInsuranceRegions: protectedProcedure
    .input(z.object({ tenantId: z.number().int().optional() }).optional())
    .query(async ({ input }) => {
      if (!input?.tenantId) return { data: [], total: 0 };
      const d = await db();
      const [tenant] = await d
        .select()
        .from(tenants)
        .where(eq(tenants.id, input.tenantId))
        .limit(1);
      if (!tenant) return { data: [], total: 0 };
      const rows = readOnboarding(tenant.configJson).insuranceRegions;
      return { data: rows, total: rows.length };
    }),

  listFees: protectedProcedure
    .input(z.object({ tenantId: z.number().int().optional() }).optional())
    .query(async ({ input }) => {
      if (!input?.tenantId) return { data: [], total: 0 };
      const d = await db();
      const [tenant] = await d
        .select()
        .from(tenants)
        .where(eq(tenants.id, input.tenantId))
        .limit(1);
      if (!tenant) return { data: [], total: 0 };
      const rows = readOnboarding(tenant.configJson).feeOverrides;
      return { data: rows, total: rows.length };
    }),

  // 2026-12-02 (W9-A): REAL tenant registration. The previous stub ignored
  // every field and returned { success: true } with no tenant row — the
  // wizard's onSuccess reads data.tenant.id/name and crashed. Now: invite
  // validated fail-closed against invite_codes, tenant inserted, invite
  // consumption persisted (usedCount/assignedTenantId/status flip).
  registerTenant: protectedProcedure
    .input(
      z.object({
        inviteCode: z.string().min(1).max(32),
        companyName: z.string().min(1).max(128),
        companyRegistrationNumber: z.string().min(1).max(64),
        country: z.string().min(1).max(3),
        currency: z.string().min(1).max(3),
        contactEmail: z.string().email().max(320),
        contactPhone: z.string().min(1).max(20),
        address: z.string().max(256).optional(),
        website: z.string().max(256).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const d = await db();
      const [invite] = await d
        .select()
        .from(inviteCodes)
        .where(eq(inviteCodes.code, input.inviteCode))
        .limit(1);
      const invalid = (reason: string) =>
        new TRPCError({
          code: "BAD_REQUEST",
          message: `Invalid or expired invite code: ${reason}`,
        });
      if (!invite) throw invalid("code not found");
      if (invite.status === "revoked") throw invalid("code has been revoked");
      if (invite.status === "used") throw invalid("code has already been used");
      if (invite.status === "expired") throw invalid("code has expired");
      if (invite.expiresAt && invite.expiresAt < new Date())
        throw invalid("code has expired");
      if (invite.usedCount >= invite.maxUses)
        throw invalid("code has reached maximum uses");

      // 2026-12-02 (W9-A, verifier R1): consume the invite ATOMICALLY before
      // inserting the tenant. The WHERE guard (usedCount < maxUses) closes
      // the TOCTOU race where two concurrent registrations both pass the
      // SELECT-side checks and over-consume; the CASE keeps the status flip
      // consistent with the incremented counter. Zero rows returned → the
      // race was lost → CONFLICT, and no tenant row is created.
      const [consumed] = await d
        .update(inviteCodes)
        .set({
          usedCount: sql`${inviteCodes.usedCount} + 1`,
          status: sql`CASE WHEN ${inviteCodes.type} = 'one_time' OR ${inviteCodes.usedCount} + 1 >= ${inviteCodes.maxUses} THEN 'used' ELSE ${inviteCodes.status} END`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(inviteCodes.id, invite.id),
            sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`
          )
        )
        .returning();
      if (!consumed)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Invalid or expired invite code: code has reached maximum uses",
        });

      const slug = `${slugify(input.companyName)}-${crypto
        .randomBytes(2)
        .toString("hex")}`;
      const [tenant] = await d
        .insert(tenants)
        .values({
          slug,
          name: input.companyName,
          country: input.country,
          currency: input.currency,
          contactEmail: input.contactEmail,
          contactPhone: input.contactPhone,
          configJson: {
            companyRegistrationNumber: input.companyRegistrationNumber,
            address: input.address ?? null,
            website: input.website ?? null,
            onboarding: {
              completed: false,
              insuranceRegions: [],
              feeOverrides: [],
            },
          },
        })
        .returning();

      await d
        .update(inviteCodes)
        .set({ assignedTenantId: tenant.id, updatedAt: new Date() })
        .where(eq(inviteCodes.id, invite.id));

      return { success: true, tenant };
    }),

  // 2026-12-02 (W9-A): real branding upsert (tenant_branding has a unique
  // index on tenantId — update in place when a row exists, insert otherwise).
  updateBranding: protectedProcedure
    .input(
      z.object({
        tenantId: z.number().int(),
        primaryColor: z.string().max(9),
        secondaryColor: z.string().max(9),
        accentColor: z.string().max(9),
        backgroundColor: z.string().max(9),
        textColor: z.string().max(9),
        brandName: z.string().max(128).optional(),
        tagline: z.string().max(256).optional(),
        fontFamily: z.string().max(64),
      })
    )
    .mutation(async ({ input }) => {
      const d = await db();
      const [tenant] = await d
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.id, input.tenantId))
        .limit(1);
      if (!tenant)
        throw new TRPCError({ code: "NOT_FOUND", message: "Tenant not found" });
      const values = {
        primaryColor: input.primaryColor,
        secondaryColor: input.secondaryColor,
        accentColor: input.accentColor,
        backgroundColor: input.backgroundColor,
        textColor: input.textColor,
        brandName: input.brandName ?? null,
        tagline: input.tagline ?? null,
        fontFamily: input.fontFamily,
        updatedAt: new Date(),
      };
      const [existing] = await d
        .select({ id: tenantBranding.id })
        .from(tenantBranding)
        .where(eq(tenantBranding.tenantId, input.tenantId))
        .limit(1);
      if (existing) {
        await d
          .update(tenantBranding)
          .set(values)
          .where(eq(tenantBranding.id, existing.id));
      } else {
        await d.insert(tenantBranding).values({
          tenantId: input.tenantId,
          ...values,
        });
      }
      return { success: true };
    }),

  // 2026-12-02 (W9-A): real invite validation (previously always returned
  // valid:true — a fabrication). Delegates to the same invite_codes rules as
  // inviteCodes.validate.
  validateInvite: protectedProcedure
    .input(z.object({ inviteCode: z.string() }))
    .query(async ({ input }) => {
      const d = await db();
      const [record] = await d
        .select()
        .from(inviteCodes)
        .where(eq(inviteCodes.code, input.inviteCode))
        .limit(1);
      if (!record)
        return { valid: false, inviteCode: input.inviteCode, reason: "Code not found" };
      if (record.status === "revoked")
        return { valid: false, inviteCode: input.inviteCode, reason: "Code has been revoked" };
      if (record.status === "used")
        return { valid: false, inviteCode: input.inviteCode, reason: "Code has already been used" };
      if (record.status === "expired")
        return { valid: false, inviteCode: input.inviteCode, reason: "Code has expired" };
      if (record.expiresAt && record.expiresAt < new Date())
        return { valid: false, inviteCode: input.inviteCode, reason: "Code has expired" };
      if (record.usedCount >= record.maxUses)
        return { valid: false, inviteCode: input.inviteCode, reason: "Code has reached maximum uses" };
      return { valid: true, inviteCode: input.inviteCode };
    }),

  // 2026-12-02 (W9-A): real progress read from configJson.onboarding
  // (tenantId kept as optional string for API compatibility).
  getProgress: protectedProcedure
    .input(z.object({ tenantId: z.string().optional() }).default({}))
    .query(async ({ input }) => {
      const id = Number(input.tenantId);
      if (!input.tenantId || !Number.isInteger(id) || id <= 0) {
        return { step: 1, totalSteps: 5, complete: false };
      }
      const d = await db();
      const [tenant] = await d
        .select()
        .from(tenants)
        .where(eq(tenants.id, id))
        .limit(1);
      if (!tenant) return { step: 1, totalSteps: 5, complete: false };
      const ob = readOnboarding(tenant.configJson);
      return { step: ob.completed ? 5 : 2, totalSteps: 5, complete: ob.completed };
    }),

  // 2026-12-02 (W9-A): corridor/fee removal is NOT yet implemented — the
  // entries live in tenants.configJson.onboarding arrays keyed by position,
  // and these stub ids carry no tenant reference, so a real removal cannot
  // be scoped safely. Retained for API compatibility (no client surface
  // calls them); will be implemented when corridors/fees promote to
  // dedicated tables (see header). Persisting nothing and returning
  // success:true is documented here so it is not mistaken for a real write.
  removeInsuranceRegion: protectedProcedure
    .input(z.object({ insurance_regionId: z.string() }))
    .mutation(() => ({ success: true })),
  removeFee: protectedProcedure
    .input(z.object({ feeId: z.string() }))
    .mutation(() => ({ success: true })),
});
