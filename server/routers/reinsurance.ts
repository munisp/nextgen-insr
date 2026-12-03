/**
 * 2026-12-01 (W9-B item 2): Reinsurance treaty/cession CRUD.
 * Closes T-W8A-DECON-5 (uiux-audit gap #6).
 *
 * Tables: ri_treaties, ri_cessions (migration 0107).
 * Authz: adminProcedure + caller-tenant scoping (W8-C G1 pattern).
 * Money: exact-kobo, integer math. Ceded + retained === premium BY
 * CONSTRUCTION (W3-B convention). Floor-ceded / exact-complement-retained.
 * Percent convention: 0 < pct ≤ 100 stored as NUMERIC(5,2).
 * Cap: cessionLimitKobo enforced; fail-closed on inactive treaty / out-of-
 * convention pct.
 *
 * NO delegations into financial routers (B3 trap — sacred).
 */

import { TRPCError } from "@trpc/server";
import { eq, desc, and, sql } from "drizzle-orm";
import { z } from "zod";

import { riTreaties, riCessions, riClaimCessions } from "../../drizzle/schema";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { enqueueOutboxEvent } from "../lib/outboxEmit";

// Exact-kobo helpers — integer math only, no floating-point money.
function floorCeded(premiumKobo: number, pct: number): number {
  return Math.floor((premiumKobo * pct) / 100);
}
function exactRetained(premiumKobo: number, cededKobo: number): number {
  return premiumKobo - cededKobo;
}

function assertTenant(ctx: { user: { tenantId?: number | null } }) {
  const tid = ctx.user.tenantId;
  if (tid == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Reinsurance operations require a tenant affiliation. (2026-12-01)",
    });
  }
  return tid;
}

export const reinsuranceRouter = router({
  // ── Treaties ──
  listTreaties: adminProcedure
    .input(
      z
        .object({
          status: z.enum(["active", "inactive"]).optional(),
          limit: z.number().int().min(1).max(100).default(20),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) return { treaties: [], total: 0 };
      const where = and(
        eq(riTreaties.tenantId, tenantId),
        input?.status ? eq(riTreaties.status, input.status) : undefined
      );
      const rows = await db
        .select()
        .from(riTreaties)
        .where(where)
        .orderBy(desc(riTreaties.createdAt))
        .limit(input?.limit ?? 20)
        .offset(input?.offset ?? 0);
      const [{ value }] = await db.select({ value: sql<number>`count(*)` }).from(riTreaties).where(eq(riTreaties.tenantId, tenantId));
      return { treaties: rows, total: Number(value) };
    }),

  getTreaty: adminProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) return null;
      const [row] = await db
        .select()
        .from(riTreaties)
        .where(and(eq(riTreaties.id, input.id), eq(riTreaties.tenantId, tenantId)))
        .limit(1);
      return row ?? null;
    }),

  createTreaty: adminProcedure
    .input(
      z.object({
        reinsurerName: z.string().min(1).max(256),
        treatyType: z.enum(["quota_share", "surplus", "xlol", "facultative"]),
        cessionPct: z.number().min(0.01).max(100),
        cessionLimitKobo: z.number().int().min(0).optional(),
        effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        effectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const [row] = await db
        .insert(riTreaties)
        .values({
          tenantId,
          reinsurerName: input.reinsurerName,
          treatyType: input.treatyType,
          cessionPct: String(input.cessionPct),
          cessionLimitKobo: input.cessionLimitKobo,
          effectiveFrom: input.effectiveFrom,
          effectiveTo: input.effectiveTo,
          createdBy: ctx.user.id,
        })
        .returning();
      return row;
    }),

  updateTreaty: adminProcedure
    .input(
      z.object({
        id: z.number(),
        reinsurerName: z.string().min(1).max(256).optional(),
        treatyType: z.enum(["quota_share", "surplus", "xlol", "facultative"]).optional(),
        cessionPct: z.number().min(0.01).max(100).optional(),
        cessionLimitKobo: z.number().int().min(0).optional(),
        effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        effectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        status: z.enum(["active", "inactive"]).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }
      const { id, ...updates } = input;
      const [existing] = await db
        .select()
        .from(riTreaties)
        .where(and(eq(riTreaties.id, id), eq(riTreaties.tenantId, tenantId)))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Treaty not found or not owned by this tenant. (2026-12-01)",
        });
      }
      const [row] = await db
        .update(riTreaties)
        .set({
          ...updates,
          cessionPct: updates.cessionPct != null ? String(updates.cessionPct) : undefined,
          updatedAt: new Date(),
        })
        .where(eq(riTreaties.id, id))
        .returning();
      return row;
    }),

  // ── Cessions ──
  listCessions: adminProcedure
    .input(
      z
        .object({
          treatyId: z.number().optional(),
          status: z.enum(["active", "reversed"]).optional(),
          limit: z.number().int().min(1).max(100).default(20),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) return { cessions: [], total: 0 };
      const where = and(
        eq(riCessions.tenantId, tenantId),
        input?.treatyId ? eq(riCessions.treatyId, input.treatyId) : undefined,
        input?.status ? eq(riCessions.status, input.status) : undefined
      );
      const rows = await db
        .select()
        .from(riCessions)
        .where(where)
        .orderBy(desc(riCessions.createdAt))
        .limit(input?.limit ?? 20)
        .offset(input?.offset ?? 0);
      const [{ value }] = await db.select({ value: sql<number>`count(*)` }).from(riCessions).where(eq(riCessions.tenantId, tenantId));
      return { cessions: rows, total: Number(value) };
    }),

  getCession: adminProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) return null;
      const [row] = await db
        .select()
        .from(riCessions)
        .where(and(eq(riCessions.id, input.id), eq(riCessions.tenantId, tenantId)))
        .limit(1);
      return row ?? null;
    }),

  createCession: adminProcedure
    .input(
      z.object({
        treatyId: z.number(),
        policyId: z.number(),
        premiumKobo: z.number().int().min(0),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }

      // Load treaty (tenant-scoped, fail-closed).
      const [treaty] = await db
        .select()
        .from(riTreaties)
        .where(
          and(eq(riTreaties.id, input.treatyId), eq(riTreaties.tenantId, tenantId))
        )
        .limit(1);
      if (!treaty) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Treaty not found or not owned by this tenant. (2026-12-01)",
        });
      }
      if (treaty.status !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Treaty is '${treaty.status}' — cessions allowed only on active treaties. (2026-12-01)`,
        });
      }

      const pct = Number(treaty.cessionPct);
      if (!(pct > 0 && pct <= 100)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Treaty cession pct (${pct}) out of convention (0,100]. (2026-12-01)`,
        });
      }

      // Exact-kobo math: floor-ceded, exact-complement-retained.
      let cededKobo = floorCeded(input.premiumKobo, pct);
      if (treaty.cessionLimitKobo != null && cededKobo > treaty.cessionLimitKobo) {
        cededKobo = Number(treaty.cessionLimitKobo);
      }
      const retainedKobo = exactRetained(input.premiumKobo, cededKobo);

      // Invariant guard (also enforced by DB CHECK, but we assert here for
      // the audit log + honest error message).
      if (cededKobo + retainedKobo !== input.premiumKobo) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Cession math invariant violated: ${cededKobo} + ${retainedKobo} ≠ ${input.premiumKobo}. (2026-12-01)`,
        });
      }

      const [row] = await db
        .insert(riCessions)
        .values({
          tenantId,
          treatyId: input.treatyId,
          policyId: input.policyId,
          premiumKobo: input.premiumKobo,
          cededKobo,
          retainedKobo,
          createdBy: ctx.user.id,
        })
        .returning();
      return row;
    }),

  // ── Summary ──
  summary: adminProcedure
    .input(z.object({ treatyId: z.number() }))
    .query(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) return null;

      const [treaty] = await db
        .select()
        .from(riTreaties)
        .where(
          and(eq(riTreaties.id, input.treatyId), eq(riTreaties.tenantId, tenantId))
        )
        .limit(1);
      if (!treaty) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Treaty not found or not owned by this tenant. (2026-12-01)",
        });
      }

      const agg = await db
        .select({
          totalPremium: sql<number>`coalesce(sum(${riCessions.premiumKobo}),0)`,
          totalCeded: sql<number>`coalesce(sum(${riCessions.cededKobo}),0)`,
          totalRetained: sql<number>`coalesce(sum(${riCessions.retainedKobo}),0)`,
          count: sql<number>`count(*)`,
        })
        .from(riCessions)
        .where(
          and(
            eq(riCessions.treatyId, input.treatyId),
            eq(riCessions.tenantId, tenantId),
            eq(riCessions.status, "active")
          )
        );

      const a = agg[0];
      return {
        treatyId: treaty.id,
        reinsurerName: treaty.reinsurerName,
        treatyType: treaty.treatyType,
        cessionPct: Number(treaty.cessionPct),
        cessionLimitKobo: treaty.cessionLimitKobo,
        totalPremiumKobo: Number(a?.totalPremium ?? 0),
        totalCededKobo: Number(a?.totalCeded ?? 0),
        totalRetainedKobo: Number(a?.totalRetained ?? 0),
        activeCessions: Number(a?.count ?? 0),
      };
    }),

  // ── W28: per-claim cession computation (claim settlement hook) ─────────────
  computeClaimCession: adminProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        policyId: z.number().int().positive(),
        claimAmountKobo: z.number().int().min(0),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      }

      // Check if a cession already exists for this claim
      const [existing] = await db
        .select()
        .from(riClaimCessions)
        .where(
          and(
            eq(riClaimCessions.claimId, input.claimId),
            eq(riClaimCessions.tenantId, tenantId)
          )
        )
        .limit(1);
      if (existing) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Claim cession already exists for claim ${input.claimId}. (2026-12-03 W28)`,
        });
      }

      // Load active treaties for this tenant
      const treaties = await db
        .select()
        .from(riTreaties)
        .where(
          and(
            eq(riTreaties.tenantId, tenantId),
            eq(riTreaties.status, "active")
          )
        )
        .orderBy(desc(riTreaties.createdAt));

      // No treaty → no cession (not an error)
      if (treaties.length === 0) {
        return {
          claimId: input.claimId,
          treatyId: null,
          cededKobo: 0,
          retainedKobo: input.claimAmountKobo,
          note: "No active treaty — full retention. (2026-12-03 W28)",
        };
      }

      // Use first active quota-share treaty
      const qsTreaty = treaties.find(t => t.treatyType === "quota_share");
      if (!qsTreaty) {
        return {
          claimId: input.claimId,
          treatyId: null,
          cededKobo: 0,
          retainedKobo: input.claimAmountKobo,
          note: "No quota-share treaty available — full retention. (2026-12-03 W28)",
        };
      }

      const pct = Number(qsTreaty.cessionPct);
      let cededKobo = floorCeded(input.claimAmountKobo, pct);
      if (qsTreaty.cessionLimitKobo != null && cededKobo > qsTreaty.cessionLimitKobo) {
        cededKobo = Number(qsTreaty.cessionLimitKobo);
      }
      const retainedKobo = exactRetained(input.claimAmountKobo, cededKobo);

      if (cededKobo + retainedKobo !== input.claimAmountKobo) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Cession math invariant violated: ${cededKobo} + ${retainedKobo} ≠ ${input.claimAmountKobo}. (2026-12-03 W28)`,
        });
      }

      // Persist with outbox in same transaction
      const cession = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(riClaimCessions)
          .values({
            tenantId,
            treatyId: qsTreaty.id,
            claimId: input.claimId,
            policyId: input.policyId,
            claimAmountKobo: input.claimAmountKobo,
            cededKobo,
            retainedKobo,
            calcTrace: {
              treatyType: qsTreaty.treatyType,
              cessionPct: pct,
              cessionLimitKobo: qsTreaty.cessionLimitKobo,
              floorCeded: true,
              invariantCheck: cededKobo + retainedKobo === input.claimAmountKobo,
            },
            status: "active",
            createdBy: ctx.user.id,
          })
          .returning();

        await enqueueOutboxEvent(tx, {
          aggregateId: String(row.id),
          aggregateType: "reinsurance.claim_cession",
          eventType: "reinsurance.claim_cession_created",
          topic: "reinsurance.claim_cession",
          payload: {
            cessionId: row.id,
            claimId: input.claimId,
            policyId: input.policyId,
            treatyId: qsTreaty.id,
            cededKobo,
            retainedKobo,
            tenantId,
          },
        });

        return row;
      });

      return {
        cessionId: cession.id,
        claimId: input.claimId,
        treatyId: qsTreaty.id,
        cededKobo,
        retainedKobo,
        calcTrace: cession.calcTrace,
      };
    }),

  listClaimCessions: adminProcedure
    .input(
      z.object({
        claimId: z.number().optional(),
        policyId: z.number().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      }).optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = assertTenant(ctx);
      const db = await getDb();
      if (!db) return { cessions: [], total: 0 };
      const where = and(
        eq(riClaimCessions.tenantId, tenantId),
        input?.claimId ? eq(riClaimCessions.claimId, input.claimId) : undefined,
        input?.policyId ? eq(riClaimCessions.policyId, input.policyId) : undefined
      );
      const rows = await db
        .select()
        .from(riClaimCessions)
        .where(where)
        .orderBy(desc(riClaimCessions.createdAt))
        .limit(input?.limit ?? 20)
        .offset(input?.offset ?? 0);
      const [{ value }] = await db.select({ value: sql<number>`count(*)` }).from(riClaimCessions).where(eq(riClaimCessions.tenantId, tenantId));
      return { cessions: rows, total: Number(value) };
    }),
});
