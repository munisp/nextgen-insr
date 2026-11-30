/**
 * underwritingAdmin.ts — W5-C (2026-12-01) admin management of UW machinery data.
 *
 * The authority matrix, underwriter tier grants and per-LoB guideline packs
 * are DATA (seeded by drizzle/0103_w5c_uw.sql); this router is how the insurer
 * manages them without migrations:
 *   - listAuthorityMatrix / upsertAuthorityTier / deleteAuthorityTier
 *   - listTierGrants / grantUnderwriterTier / revokeUnderwriterTier
 *   - listGuidelinePacks / createGuidelinePackVersion (versioned: the new
 *     version activates and the previous active retires — packs are never
 *     mutated in place, so historical decisions stay traceable to the pack
 *     version enforced at the time)
 *
 * Reads are staff/underwriter-gated (resolveCallerAuthority); writes are
 * adminProcedure + audited (auditLog, non-blocking by repo convention).
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { auditLog } from "../../drizzle/schema";
import {
  uwAuthorityMatrix,
  uwGuidelinePacks,
  uwUnderwriterTiers,
} from "../../drizzle/schema.uw";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import {
  UW_AUTHORITY_TIERS,
  resolveCallerAuthority,
} from "../lib/underwritingAuthority";
import { parseGuidelineRules } from "../lib/uwGuidelines";

async function requireDb() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return db;
}

async function emitAdminAudit(
  db: Awaited<ReturnType<typeof getDb>>,
  action: string,
  resourceId: string | number,
  userId: number | undefined,
  details: Record<string, unknown>
): Promise<void> {
  if (!db) return;
  // 2026-12-01 (W5-C fix1, F3): admin audit mirrors are best-effort (they
  // must not roll back the config change) but never silent — catch + loud log.
  try {
    await db.insert(auditLog).values({
      action,
      resource: "uw_admin",
      resourceId: String(resourceId),
      agentId: userId ?? null,
      metadata: { ...details, userId: userId ?? null },
      createdAt: new Date(),
    });
  } catch (e) {
    console.error(
      `[uw-audit-LOUD] audit_log insert FAILED for ${action} on uw_admin ${resourceId} ` +
        `(user ${userId ?? "unknown"}): ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

const tierEnum = z.enum(UW_AUTHORITY_TIERS);

export const underwritingAdminRouter = router({
  // ── Authority matrix ──────────────────────────────────────────────────────
  listAuthorityMatrix: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    await resolveCallerAuthority(db, ctx);
    return db.select().from(uwAuthorityMatrix).orderBy(uwAuthorityMatrix.coverageType, uwAuthorityMatrix.maxSumInsured);
  }),

  upsertAuthorityTier: adminProcedure
    .input(
      z.object({
        coverageType: z.string().min(1).max(32),
        tier: tierEnum,
        maxSumInsured: z.number().positive(),
        requiresMakerChecker: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [existing] = await db
        .select()
        .from(uwAuthorityMatrix)
        .where(
          and(
            eq(uwAuthorityMatrix.coverageType, input.coverageType),
            eq(uwAuthorityMatrix.tier, input.tier)
          )
        )
        .limit(1);
      if (existing) {
        const [row] = await db
          .update(uwAuthorityMatrix)
          .set({
            maxSumInsured: String(input.maxSumInsured),
            requiresMakerChecker: input.requiresMakerChecker,
            updatedAt: new Date(),
          })
          .where(eq(uwAuthorityMatrix.id, existing.id))
          .returning();
        await emitAdminAudit(db, "uw.authority_tier_updated", row.id, ctx.user?.id, input);
        return row;
      }
      const [row] = await db
        .insert(uwAuthorityMatrix)
        .values({
          coverageType: input.coverageType,
          tier: input.tier,
          maxSumInsured: String(input.maxSumInsured),
          requiresMakerChecker: input.requiresMakerChecker,
        })
        .returning();
      await emitAdminAudit(db, "uw.authority_tier_created", row.id, ctx.user?.id, input);
      return row;
    }),

  deleteAuthorityTier: adminProcedure
    .input(z.object({ coverageType: z.string().min(1).max(32), tier: tierEnum }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      // Fail-closed guard: the 'ALL' fallback band must stay complete or
      // resolution has no floor and every unmatched amount escalates.
      if (input.coverageType === "ALL") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The 'ALL' fallback authority band cannot be deleted — update it instead (fail-closed floor)",
        });
      }
      const deleted = await db
        .delete(uwAuthorityMatrix)
        .where(
          and(
            eq(uwAuthorityMatrix.coverageType, input.coverageType),
            eq(uwAuthorityMatrix.tier, input.tier)
          )
        )
        .returning({ id: uwAuthorityMatrix.id });
      await emitAdminAudit(db, "uw.authority_tier_deleted", `${input.coverageType}/${input.tier}`, ctx.user?.id, {
        deleted: deleted.length,
      });
      return { deleted: deleted.length };
    }),

  // ── Underwriter tier grants ───────────────────────────────────────────────
  listTierGrants: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    await resolveCallerAuthority(db, ctx);
    return db.select().from(uwUnderwriterTiers).orderBy(uwUnderwriterTiers.userId);
  }),

  grantUnderwriterTier: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), tier: tierEnum }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [existing] = await db
        .select()
        .from(uwUnderwriterTiers)
        .where(eq(uwUnderwriterTiers.userId, input.userId))
        .limit(1);
      if (existing) {
        const [row] = await db
          .update(uwUnderwriterTiers)
          .set({ tier: input.tier, grantedBy: ctx.user?.id ?? null, updatedAt: new Date() })
          .where(eq(uwUnderwriterTiers.id, existing.id))
          .returning();
        await emitAdminAudit(db, "uw.tier_grant_updated", row.id, ctx.user?.id, input);
        return row;
      }
      const [row] = await db
        .insert(uwUnderwriterTiers)
        .values({ userId: input.userId, tier: input.tier, grantedBy: ctx.user?.id ?? null })
        .returning();
      await emitAdminAudit(db, "uw.tier_grant_created", row.id, ctx.user?.id, input);
      return row;
    }),

  revokeUnderwriterTier: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      // Revocation returns the underwriter to the junior default (least
      // privilege) — it does not remove their stakeholder profile.
      const deleted = await db
        .delete(uwUnderwriterTiers)
        .where(eq(uwUnderwriterTiers.userId, input.userId))
        .returning({ id: uwUnderwriterTiers.id });
      await emitAdminAudit(db, "uw.tier_grant_revoked", input.userId, ctx.user?.id, {
        deleted: deleted.length,
      });
      return { deleted: deleted.length };
    }),

  // ── Guideline packs (versioned) ───────────────────────────────────────────
  listGuidelinePacks: protectedProcedure
    .input(z.object({ coverageType: z.string().max(32).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      await resolveCallerAuthority(db, ctx);
      const condition = input?.coverageType
        ? eq(uwGuidelinePacks.coverageType, input.coverageType)
        : undefined;
      return db
        .select()
        .from(uwGuidelinePacks)
        .where(condition)
        .orderBy(uwGuidelinePacks.coverageType, desc(uwGuidelinePacks.version));
    }),

  createGuidelinePackVersion: adminProcedure
    .input(
      z.object({
        coverageType: z.string().min(1).max(32),
        rules: z.record(z.string(), z.unknown()),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      // A malformed rules document fails closed — a pack that cannot be
      // parsed can never be enforced, so it must not become active.
      if (!parseGuidelineRules(input.rules)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "rules must be a structured guideline object (requiredDocs, loadingPctBounds, maxSumInsured, triggers, regulatoryNotes)",
        });
      }
      const [latest] = await db
        .select()
        .from(uwGuidelinePacks)
        .where(eq(uwGuidelinePacks.coverageType, input.coverageType))
        .orderBy(desc(uwGuidelinePacks.version))
        .limit(1);
      const nextVersion = (latest?.version ?? 0) + 1;
      if (latest) {
        await db
          .update(uwGuidelinePacks)
          .set({ status: "retired", updatedAt: new Date() })
          .where(
            and(
              eq(uwGuidelinePacks.coverageType, input.coverageType),
              eq(uwGuidelinePacks.status, "active")
            )
          );
      }
      const [row] = await db
        .insert(uwGuidelinePacks)
        .values({
          coverageType: input.coverageType,
          version: nextVersion,
          status: "active",
          rules: input.rules,
          createdBy: ctx.user?.id ?? null,
        })
        .returning();
      await emitAdminAudit(db, "uw.guideline_pack_activated", row.id, ctx.user?.id, {
        coverageType: input.coverageType,
        version: nextVersion,
      });
      return row;
    }),
});

export type UnderwritingAdminRouter = typeof underwritingAdminRouter;
