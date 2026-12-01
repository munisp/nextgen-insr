/**
 * Invite Code Router — Generate, validate, list, and revoke partner invite codes.
 * Only admins/super-admins can generate codes; public validation is allowed for onboarding.
 *
 * 2026-12-02 (W9-A e2e cycle 3): REMOVED the module-level in-memory `store`
 * mock. The previous implementation kept every record in a per-process array
 * ("production: replace with DB" TODO) and NEVER consulted the real
 * invite_codes table — seed.mjs §33 seeds DEMO-PARTNER-2026, yet
 * inviteCodes.validate returned { valid:false, reason:"Code not found" } in CI
 * (playwright trace 0-trace.network, response body captured). White-label
 * partner onboarding could never advance past step 1 in any real deployment,
 * and all generated codes vanished on every server restart. Every procedure
 * below now runs against the drizzle `inviteCodes` table
 * (drizzle/schema.ts:2668 — column shapes match the old record interface 1:1).
 *
 * Fail-closed: DB unavailable → INTERNAL_SERVER_ERROR, never a fabricated
 * valid:true. All zod inputs and return shapes are unchanged (InviteCodeManager.tsx
 * and PartnerOnboarding.tsx consume them as-is).
 */
import crypto from "crypto";

import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, ilike, isNotNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";

import { inviteCodes } from "../../drizzle/schema";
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

function generateCode(): string {
  return "RF-" + crypto.randomBytes(6).toString("hex").toUpperCase();
}

export const inviteCodesRouter = router({
  /** Admin: Generate a new invite code */
  generate: protectedProcedure
    .input(
      z.object({
        type: z.enum(["one_time", "multi_use"]).default("one_time"),
        maxUses: z.number().int().min(1).max(1000).default(1),
        partnerName: z.string().max(128).optional(),
        partnerEmail: z.string().email().max(320).optional(),
        notes: z.string().max(500).optional(),
        expiresAt: z.string().datetime().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await db();
      const code = generateCode();
      const [record] = await d
        .insert(inviteCodes)
        .values({
          code,
          type: input.type,
          status: "active",
          maxUses: input.type === "one_time" ? 1 : input.maxUses,
          usedCount: 0,
          createdBy: ctx.user?.id ?? null,
          assignedTenantId: null,
          partnerName: input.partnerName ?? null,
          partnerEmail: input.partnerEmail ?? null,
          notes: input.notes ?? null,
          expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        })
        .returning();
      return record;
    }),

  /** Admin: List all invite codes with pagination */
  list: protectedProcedure
    .input(
      z
        .object({
          page: z.number().int().min(1).default(1),
          limit: z.number().int().min(1).max(100).default(20),
          status: z.enum(["active", "used", "expired", "revoked"]).optional(),
          search: z.string().max(128).optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const d = await db();
      const { page = 1, limit = 20, status, search } = input ?? {};
      const conditions: SQL[] = [];
      if (status) conditions.push(eq(inviteCodes.status, status));
      if (search) {
        const q = `%${search}%`;
        const searchCond = or(
          ilike(inviteCodes.code, q),
          ilike(inviteCodes.partnerName, q),
          ilike(inviteCodes.partnerEmail, q)
        );
        if (searchCond) conditions.push(searchCond);
      }
      const where = conditions.length ? and(...conditions) : undefined;
      const [items, totalRows] = await Promise.all([
        d
          .select()
          .from(inviteCodes)
          .where(where)
          .orderBy(desc(inviteCodes.createdAt))
          .limit(limit)
          .offset((page - 1) * limit),
        d.select({ total: count() }).from(inviteCodes).where(where),
      ]);
      const total = totalRows[0]?.total ?? 0;
      return {
        items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }),

  /** Public: Validate an invite code (used during partner onboarding) */
  validate: protectedProcedure
    .input(z.object({ code: z.string().min(1).max(32) }))
    .query(async ({ input }) => {
      const d = await db();
      const [record] = await d
        .select()
        .from(inviteCodes)
        .where(eq(inviteCodes.code, input.code))
        .limit(1);
      if (!record) return { valid: false, reason: "Code not found" };
      if (record.status === "revoked")
        return { valid: false, reason: "Code has been revoked" };
      if (record.status === "used")
        return { valid: false, reason: "Code has already been used" };
      if (record.status === "expired")
        return { valid: false, reason: "Code has expired" };
      if (record.expiresAt && record.expiresAt < new Date()) {
        // 2026-12-02 (W9-A): lazily persist the expiry transition (was
        // in-memory only; the flip was lost on restart).
        await d
          .update(inviteCodes)
          .set({ status: "expired", updatedAt: new Date() })
          .where(eq(inviteCodes.id, record.id));
        return { valid: false, reason: "Code has expired" };
      }
      if (record.usedCount >= record.maxUses) {
        await d
          .update(inviteCodes)
          .set({ status: "used", updatedAt: new Date() })
          .where(eq(inviteCodes.id, record.id));
        return { valid: false, reason: "Code has reached maximum uses" };
      }
      return {
        valid: true,
        code: record.code,
        type: record.type,
        partnerName: record.partnerName,
        partnerEmail: record.partnerEmail,
        remainingUses: record.maxUses - record.usedCount,
      };
    }),

  /** Internal: Mark a code as used (called during tenant creation) */
  markUsed: protectedProcedure
    .input(z.object({ code: z.string(), tenantId: z.number().int() }))
    .mutation(async ({ input }) => {
      const d = await db();
      const [record] = await d
        .select()
        .from(inviteCodes)
        .where(eq(inviteCodes.code, input.code))
        .limit(1);
      if (!record)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Invite code not found",
        });
      // 2026-12-02 (W9-A, verifier R1): the exhaustion decision and the
      // consumption guard both live INSIDE the UPDATE — a JS-side decision
      // from the SELECT above is stale under concurrency (TOCTOU: two
      // requests could both pass a JS check and over-consume / leave
      // status="active" at maxUses). The WHERE guard makes consumption
      // itself atomic: zero rows returned → the race was lost → CONFLICT.
      const [updated] = await d
        .update(inviteCodes)
        .set({
          usedCount: sql`${inviteCodes.usedCount} + 1`,
          assignedTenantId: input.tenantId,
          status: sql`CASE WHEN ${inviteCodes.type} = 'one_time' OR ${inviteCodes.usedCount} + 1 >= ${inviteCodes.maxUses} THEN 'used' ELSE ${inviteCodes.status} END`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(inviteCodes.id, record.id),
            sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`
          )
        )
        .returning();
      if (!updated)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Invite code has reached maximum uses",
        });
      return updated;
    }),

  /** Admin: Revoke an invite code */
  revoke: protectedProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input }) => {
      const d = await db();
      const [updated] = await d
        .update(inviteCodes)
        .set({ status: "revoked", updatedAt: new Date() })
        .where(eq(inviteCodes.id, input.id))
        .returning();
      if (!updated)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Invite code not found",
        });
      return updated;
    }),

  /** Admin: Get stats about invite codes */
  stats: protectedProcedure.query(async () => {
    const d = await db();
    const [byStatus, tenantsCreated] = await Promise.all([
      d
        .select({ status: inviteCodes.status, n: count() })
        .from(inviteCodes)
        .groupBy(inviteCodes.status),
      d
        .select({ n: count() })
        .from(inviteCodes)
        .where(isNotNull(inviteCodes.assignedTenantId)),
    ]);
    const bucket = { active: 0, used: 0, expired: 0, revoked: 0 } as Record<
      string,
      number
    >;
    let total = 0;
    for (const row of byStatus) {
      bucket[row.status] = row.n;
      total += row.n;
    }
    return {
      total,
      active: bucket.active,
      used: bucket.used,
      expired: bucket.expired,
      revoked: bucket.revoked,
      totalTenantsCreated: tenantsCreated[0]?.n ?? 0,
    };
  }),
});
