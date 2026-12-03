/**
 * actuaryAdmin.ts — W34-D (2026-11-28) actuary_admin mutation surface.
 * Design: actuary-design/design.md Appendix E + §7.2/§7.4.
 *
 * Every procedure runs behind actuaryAdminProcedure (see
 * routers/actuaryRoleGuard.ts): actuary_admin Permify permission, ALWAYS
 * Permify-checked, fail-closed — Permify-down denies (W23 posture).
 *
 *   upsertRateVersion    draft → filing → approved → retired lifecycle.
 *                        draft→filing and filing→approved REQUIRE a NAICOM
 *                        filing reference (§7.2 filing-readiness gate); the
 *                        filing ref is captured here (RateAdmin page).
 *                        Approve retires any other approved version for the
 *                        same line in the SAME transaction (single-active
 *                        invariant, Appendix D — the Go service enforces it
 *                        again transactionally on activate).
 *   approveRun           completed → approved for reserve/capital runs
 *                        (filing eligibility flip, §7.2). Refuses to approve
 *                        runs in any other status (no silent rewrites).
 *   upsertAssumptionSet  naicomFilingReady gate: flipping the attestation
 *                        true records approvedBy/approvedAt from the caller
 *                        (a human attestation, never auto-set).
 *   manageReferralRules  rule CRUD + priority reordering (Appendix E).
 *
 * All money/metadata writes follow the W29 fail-closed DB posture:
 * unavailable DB → PRECONDITION_FAILED, never a silent in-memory success.
 *
 * 2026-11-29 (C6 port, closes T-C5-1): ported from the deleted
 * insureportal/server/routers/actuaryAdmin.ts (commit f959477b). Root
 * adaptations (behavior-preserving, same as actuary.ts): requireRealDb
 * collapses to `!db` (root getDb() returns null when unconfigured; no
 * _isNoop marker chain in this tree), and audit rows go through the
 * hash-chained writeAuditLog (server/lib/auditLogger.ts) instead of direct
 * unchained auditLog inserts.
 *
 * RELATIONSHIP TO server/routers/actuarialRatesAdmin.ts (root, F-11/A1):
 * both surfaces administer rating lifecycles but they own DISJOINT tables —
 * actuarialRatesAdmin manages the unified table-driven rating engine's
 * rating_tables / rating_factors (drizzle/schema.ts; draft → filed → active
 * → retired, atomic retire of the prior active table per scope key, used by
 * server/lib/ratingEngine.ts at premium-calculation time), while this
 * actuaryAdmin router manages the actuary engine's act_rate_versions /
 * act_assumption_sets / act_referral_rules (the W34 design's NAICOM-facing
 * registry the Go pricing service activates from). The overlap is deliberate
 * dual-registry, NOT silent duplication: rating_tables is the legacy
 * portal-wide engine; act_rate_versions is the NAICOM filing-tracked
 * actuary-engine registry (design §7.2 filing-readiness gate). A future
 * consolidation ticket may unify the two registries — out of C6 scope
 * (recorded here so the duality is never mistaken for accidental drift).
 *
 * GO-SERVICE ACTIVATION COUPLING: on approve, this router retires sibling
 * approved versions and flips the target row in one transaction (the
 * single-active invariant at the PG layer). ACTIVATION against the pricing
 * service is owned by the Go side: it re-enforces single-active
 * transactionally when a version is activated (design Appendix D) — the
 * adapter endpoint for that flow is actuaryAdapter.activateRateVersion,
 * which this router deliberately does NOT call (ip semantics preserved:
 * PG lifecycle here, Go activation there).
 */
import { TRPCError } from "@trpc/server";
import { eq, and, asc, ne, sql } from "drizzle-orm";
import { z } from "zod";

import {
  actProductLines,
  actRateVersions,
  actAssumptionSets,
  actReserveRuns,
  actCapitalRuns,
  actReferralRules,
  actExposureLimits,
  actModelRegistry,
  actModelLifecycleEvents,
  rbcFactorVersions,
} from "@schema";

import { router } from "../_core/trpc";
import { getDb } from "../db";
import { actuaryAdminProcedure } from "./actuaryRoleGuard";
import { writeAuditLog } from "../lib/auditLogger";
import { enqueueOutboxEvent } from "../lib/outboxEmit";

const productLineSchema = z.string().min(1).max(64);

/** W29 fail-closed posture (mirrors savingsProducts.deposit).
 *  2026-11-29 (C6): root getDb() returns null when unconfigured (no _isNoop
 *  marker chain in this tree) — see header adaptation note. */
async function requireRealDb() {
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Actuary admin mutations require the database; no database is configured (fail-closed — never a silent in-memory success).",
    });
  }
  return db;
}

// 2026-11-29 (C6): ip wrote unchained direct auditLog inserts; root
// convention is the hash-chained writeAuditLog (best-effort, never throws —
// server/db.ts). Same actions/resources/metadata; agentId carries the caller
// where the ip metadata carried userId (userId kept in metadata verbatim).
async function audit(entry: {
  action: string;
  resourceId: string;
  metadata: Record<string, unknown>;
}) {
  await writeAuditLog({
    // ip carries userId inside metadata on every call site — promote it to
    // agentId (root auditLog actor column) and keep it in metadata verbatim.
    agentId:
      typeof entry.metadata.userId === "number"
        ? entry.metadata.userId
        : null,
    action: entry.action,
    resource: "actuary_engine",
    resourceId: entry.resourceId,
    status: "success",
    metadata: entry.metadata,
  });
}

export const actuaryAdminRouter = router({
  upsertRateVersion: actuaryAdminProcedure("manage_rates")
    .input(
      z.object({
        productLine: productLineSchema,
        version: z.string().min(1).max(32),
        action: z.enum(["create", "submitFiling", "approve", "retire"]),
        naicomFilingRef: z.string().min(1).max(128).optional(),
        effectiveFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        effectiveTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        modelRegistryId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      const [line] = await db
        .select()
        .from(actProductLines)
        .where(eq(actProductLines.code, input.productLine as never))
        .limit(1);
      if (!line) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Unknown actuary product line: ${input.productLine}`,
        });
      }
      const [existing] = await db
        .select()
        .from(actRateVersions)
        .where(
          and(
            eq(actRateVersions.productLineId, line.id),
            eq(actRateVersions.version, input.version)
          )
        )
        .limit(1);

      if (input.action === "create") {
        if (existing) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Rate version ${input.version} already exists for ${input.productLine} (unique(productLineId, version)).`,
          });
        }
        const [created] = await db
          .insert(actRateVersions)
          .values({
            productLineId: line.id,
            version: input.version,
            status: "draft",
            effectiveFrom: input.effectiveFrom
              ? new Date(input.effectiveFrom)
              : null,
            effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
            naicomFilingRef: input.naicomFilingRef ?? null,
            modelRegistryId: input.modelRegistryId ?? null,
            createdBy: ctx.user!.id,
          })
          .returning();
        await audit({
          action: "actuary_rate_version_created",
          resourceId: String(created.id),
          metadata: {
            productLine: input.productLine,
            version: input.version,
            userId: ctx.user!.id,
          },
        });
        return { id: created.id, status: created.status, transitioned: false as const };
      }

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Rate version ${input.version} not found for ${input.productLine}.`,
        });
      }

      // Lifecycle state machine (design Appendix E): draft → filing →
      // approved → retired. Skips are forbidden — an unfiled draft must
      // never jump to approved.
      const transitions: Record<string, string> = {
        submitFiling: "draft",
        approve: "filing",
        retire: "approved",
      };
      const expectedFrom = transitions[input.action];
      if (existing.status !== expectedFrom) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Illegal transition ${existing.status} → ${input.action} (expected status '${expectedFrom}'). Lifecycle: draft → filing → approved → retired.`,
        });
      }

      if (input.action === "submitFiling") {
        // Filing transition requires the NAICOM reference — either already
        // captured on the row or supplied with this call.
        const ref = input.naicomFilingRef ?? existing.naicomFilingRef;
        if (!ref) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "draft → filing requires a NAICOM filing reference (naicomFilingRef). Rates must be filed before approval (design §7.2).",
          });
        }
        const [updated] = await db
          .update(actRateVersions)
          .set({
            status: "filing",
            naicomFilingRef: ref,
            effectiveFrom: input.effectiveFrom
              ? new Date(input.effectiveFrom)
              : existing.effectiveFrom,
            effectiveTo: input.effectiveTo
              ? new Date(input.effectiveTo)
              : existing.effectiveTo,
            updatedAt: new Date(),
          })
          .where(eq(actRateVersions.id, existing.id))
          .returning();
        await audit({
          action: "actuary_rate_version_filing_submitted",
          resourceId: String(updated.id),
          metadata: {
            productLine: input.productLine,
            version: input.version,
            naicomFilingRef: ref,
            userId: ctx.user!.id,
          },
        });
        return { id: updated.id, status: updated.status, transitioned: true as const };
      }

      if (input.action === "approve") {
        // Approved requires the filing ref captured at the filing stage —
        // the NAICOM-filing-readiness gate is enforced twice (here and at
        // submitFiling) so it cannot be bypassed by direct row edits.
        if (!existing.naicomFilingRef) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "filing → approved requires a NAICOM filing reference on the version row.",
          });
        }
        // Single-active-per-line invariant (Appendix D): retire every other
        // approved version for this line in the SAME transaction.
        const [updated] = await db.transaction(async tx => {
          await tx
            .update(actRateVersions)
            .set({ status: "retired", updatedAt: new Date() })
            .where(
              and(
                eq(actRateVersions.productLineId, line.id),
                eq(actRateVersions.status, "approved"),
                ne(actRateVersions.id, existing.id)
              )
            );
          const [row] = await tx
            .update(actRateVersions)
            .set({
              status: "approved",
              approvedBy: ctx.user!.id,
              approvedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(actRateVersions.id, existing.id))
            .returning();
          return [row];
        });
        await audit({
          action: "actuary_rate_version_approved",
          resourceId: String(updated.id),
          metadata: {
            productLine: input.productLine,
            version: input.version,
            naicomFilingRef: existing.naicomFilingRef,
            userId: ctx.user!.id,
          },
        });
        return { id: updated.id, status: updated.status, transitioned: true as const };
      }

      // retire
      const [updated] = await db
        .update(actRateVersions)
        .set({ status: "retired", updatedAt: new Date() })
        .where(eq(actRateVersions.id, existing.id))
        .returning();
      await audit({
        action: "actuary_rate_version_retired",
        resourceId: String(updated.id),
        metadata: {
          productLine: input.productLine,
          version: input.version,
          userId: ctx.user!.id,
        },
      });
      return { id: updated.id, status: updated.status, transitioned: true as const };
    }),

  approveRun: actuaryAdminProcedure("approve_runs")
    .input(
      z.object({
        kind: z.enum(["reserve", "capital"]),
        id: z.number().int().positive(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      const table =
        input.kind === "reserve" ? actReserveRuns : actCapitalRuns;
      const [run] = await db
        .select()
        .from(table)
        .where(eq(table.id, input.id))
        .limit(1);
      if (!run) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `${input.kind} run ${input.id} not found.`,
        });
      }
      if (run.status !== "completed") {
        // Never silently rewrite a run that is not awaiting approval —
        // the filing-eligibility flip is a controlled transition (§7.2).
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `${input.kind} run ${input.id} is in status '${run.status}', not 'completed' — nothing to approve.`,
        });
      }
      const [updated] = await db
        .update(table)
        .set({
          status: "approved",
          approvedBy: ctx.user!.id,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(table.id, input.id))
        .returning();
      await audit({
        action: `actuary_${input.kind}_run_approved`,
        resourceId: String(updated.id),
        metadata: { kind: input.kind, userId: ctx.user!.id },
      });
      return { id: updated.id, kind: input.kind, status: updated.status };
    }),

  upsertAssumptionSet: actuaryAdminProcedure("manage_assumptions")
    .input(
      z.object({
        name: z.string().min(1).max(128),
        scope: z.enum(["pricing", "reserving", "capital", "life"]),
        version: z.string().min(1).max(32),
        payload: z.record(z.string(), z.unknown()),
        // naicomFilingReady gate: flipping true is a human attestation by
        // the actuary_admin caller — recorded with approvedBy/approvedAt.
        naicomFilingReady: z.boolean().default(false),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      const [existing] = await db
        .select()
        .from(actAssumptionSets)
        .where(
          and(
            eq(actAssumptionSets.name, input.name),
            eq(actAssumptionSets.scope, input.scope),
            eq(actAssumptionSets.version, input.version)
          )
        )
        .limit(1);
      const filingAttestation =
        input.naicomFilingReady && !existing?.naicomFilingReady;
      if (existing) {
        const [updated] = await db
          .update(actAssumptionSets)
          .set({
            payload: input.payload,
            naicomFilingReady: input.naicomFilingReady,
            // Only a NEW attestation flips the approver; clearing the flag
            // keeps the prior approver audit fields untouched.
            ...(filingAttestation
              ? { approvedBy: ctx.user!.id, approvedAt: new Date() }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(actAssumptionSets.id, existing.id))
          .returning();
        await audit({
          action: "actuary_assumption_set_updated",
          resourceId: String(updated.id),
          metadata: {
            name: input.name,
            scope: input.scope,
            version: input.version,
            naicomFilingReady: input.naicomFilingReady,
            userId: ctx.user!.id,
          },
        });
        return { id: updated.id, created: false as const, naicomFilingReady: updated.naicomFilingReady };
      }
      const [created] = await db
        .insert(actAssumptionSets)
        .values({
          name: input.name,
          scope: input.scope,
          version: input.version,
          payload: input.payload,
          naicomFilingReady: input.naicomFilingReady,
          ...(filingAttestation
            ? { approvedBy: ctx.user!.id, approvedAt: new Date() }
            : {}),
        })
        .returning();
      await audit({
        action: "actuary_assumption_set_created",
        resourceId: String(created.id),
        metadata: {
          name: input.name,
          scope: input.scope,
          version: input.version,
          naicomFilingReady: input.naicomFilingReady,
          userId: ctx.user!.id,
        },
      });
      return { id: created.id, created: true as const, naicomFilingReady: created.naicomFilingReady };
    }),

  manageReferralRules: actuaryAdminProcedure("manage_referral_rules")
    .input(
      z.object({
        action: z.enum(["upsert", "disable", "reorder"]),
        rule: z
          .object({
            id: z.number().int().positive().optional(),
            productLine: productLineSchema,
            predicate: z.record(z.string(), z.unknown()),
            action: z.enum(["refer", "decline"]),
            reasonCode: z.string().min(1).max(64),
            priority: z.number().int().min(0).max(10000).default(100),
            isActive: z.boolean().default(true),
          })
          .optional(),
        priorities: z
          .array(
            z.object({
              id: z.number().int().positive(),
              priority: z.number().int().min(0).max(10000),
            })
          )
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();

      if (input.action === "reorder") {
        if (!input.priorities || input.priorities.length === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "reorder requires a non-empty priorities array.",
          });
        }
        await db.transaction(async tx => {
          for (const p of input.priorities!) {
            await tx
              .update(actReferralRules)
              .set({ priority: p.priority, updatedAt: new Date() })
              .where(eq(actReferralRules.id, p.id));
          }
        });
        await audit({
          action: "actuary_referral_rules_reordered",
          resourceId: "*",
          metadata: { priorities: input.priorities, userId: ctx.user!.id },
        });
        return { reordered: input.priorities.length };
      }

      const rule = input.rule;
      if (!rule) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${input.action} requires the rule payload.`,
        });
      }

      if (input.action === "disable") {
        if (!rule.id) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "disable requires rule.id.",
          });
        }
        const [updated] = await db
          .update(actReferralRules)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(actReferralRules.id, rule.id))
          .returning();
        if (!updated) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Referral rule ${rule.id} not found.`,
          });
        }
        await audit({
          action: "actuary_referral_rule_disabled",
          resourceId: String(updated.id),
          metadata: { userId: ctx.user!.id },
        });
        return { id: updated.id, isActive: updated.isActive };
      }

      // upsert
      const [line] = await db
        .select()
        .from(actProductLines)
        .where(eq(actProductLines.code, rule.productLine as never))
        .limit(1);
      if (!line) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Unknown actuary product line: ${rule.productLine}`,
        });
      }
      if (rule.id) {
        const [updated] = await db
          .update(actReferralRules)
          .set({
            productLineId: line.id,
            predicate: rule.predicate,
            action: rule.action,
            reasonCode: rule.reasonCode,
            priority: rule.priority,
            isActive: rule.isActive,
            updatedAt: new Date(),
          })
          .where(eq(actReferralRules.id, rule.id))
          .returning();
        if (!updated) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Referral rule ${rule.id} not found.`,
          });
        }
        await audit({
          action: "actuary_referral_rule_updated",
          resourceId: String(updated.id),
          metadata: {
            productLine: rule.productLine,
            reasonCode: rule.reasonCode,
            userId: ctx.user!.id,
          },
        });
        return { id: updated.id, created: false as const };
      }
      const [created] = await db
        .insert(actReferralRules)
        .values({
          productLineId: line.id,
          predicate: rule.predicate,
          action: rule.action,
          reasonCode: rule.reasonCode,
          priority: rule.priority,
          isActive: rule.isActive,
        })
        .returning();
      await audit({
        action: "actuary_referral_rule_created",
        resourceId: String(created.id),
        metadata: {
          productLine: rule.productLine,
          reasonCode: rule.reasonCode,
          userId: ctx.user!.id,
        },
      });
      return { id: created.id, created: true as const };
    }),

  // Read-back for the RateAdmin page: versions + rules listings belong to
  // the admin surface (gated like the mutations above).
  // 2026-11-30 (W5-A item 5): product-line + exposure-limit admin. The
  // act_product_lines registry was unseeded with no admin surface (nothing
  // could become a managed line); limits are administered here because the
  // Go pricing service now REFUSES to rate a managed line that has no
  // limits row (fail-closed, pricing/internal/service/service.go step 4a).
  upsertProductLine: actuaryAdminProcedure("manage_rates")
    .input(
      z.object({
        // PG enum act_product_line enforces the code set (fail-closed —
        // single source of truth; do not duplicate the list here).
        code: productLineSchema,
        name: z.string().min(1).max(128),
        ratingStyle: z.enum([
          "frequency_severity", "burning_cost", "mortality_based", "exposure_based", "parametric",
        ]),
        isActive: z.boolean().default(true),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      const [row] = await db
        .insert(actProductLines)
        .values({
          code: input.code as typeof actProductLines.$inferInsert.code,
          name: input.name,
          ratingStyle: input.ratingStyle,
          isActive: input.isActive,
        })
        .onConflictDoUpdate({
          target: actProductLines.code,
          set: { name: input.name, ratingStyle: input.ratingStyle, isActive: input.isActive, updatedAt: new Date() },
        })
        .returning();
      await audit({
        action: "actuary_product_line_upsert",
        resourceId: input.code,
        metadata: { userId: ctx.user!.id, code: input.code, isActive: input.isActive },
      });
      return row;
    }),

  upsertExposureLimits: actuaryAdminProcedure("manage_rates")
    .input(
      z.object({
        productLine: productLineSchema,
        maxSumInsured: z.number().positive().optional(),
        maxPremium: z.number().positive().optional(),
        maxAggregateExposure: z.number().positive().optional(),
        geoAccumulationLimit: z.record(z.string(), z.number().positive()).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      // The line must exist (managed registry) — limits on an unknown line
      // fail closed via the FK, surfaced honestly.
      const [line] = await db
        .select({ id: actProductLines.id })
        .from(actProductLines)
        .where(eq(actProductLines.code, input.productLine as typeof actProductLines.$inferSelect.code))
        .limit(1);
      if (!line) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `act_product_lines has no line '${input.productLine}' — create it (upsertProductLine) before setting limits`,
        });
      }
      if (
        input.maxSumInsured == null && input.maxPremium == null &&
        input.maxAggregateExposure == null && input.geoAccumulationLimit == null
      ) {
        // A limits row with ALL fields null would leave the line bounded
        // in name only — the fail-closed step 4a would pass while nothing
        // is actually limited. Refuse.
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "at least one limit field is required (an all-null limits row is a false bound)",
        });
      }
      const [row] = await db
        .insert(actExposureLimits)
        .values({
          productLineId: line.id,
          maxSumInsured: input.maxSumInsured != null ? String(input.maxSumInsured) : null,
          maxPremium: input.maxPremium != null ? String(input.maxPremium) : null,
          maxAggregateExposure: input.maxAggregateExposure != null ? String(input.maxAggregateExposure) : null,
          geoAccumulationLimit: input.geoAccumulationLimit ?? null,
        })
        .onConflictDoUpdate({
          target: actExposureLimits.productLineId,
          set: {
            maxSumInsured: input.maxSumInsured != null ? String(input.maxSumInsured) : null,
            maxPremium: input.maxPremium != null ? String(input.maxPremium) : null,
            maxAggregateExposure: input.maxAggregateExposure != null ? String(input.maxAggregateExposure) : null,
            geoAccumulationLimit: input.geoAccumulationLimit ?? null,
            updatedAt: new Date(),
          },
        })
        .returning();
      await audit({
        action: "actuary_exposure_limits_upsert",
        resourceId: input.productLine,
        metadata: { userId: ctx.user!.id, productLine: input.productLine },
      });
      return row;
    }),

  // 2026-11-30 (W5-A item 6): DUAL REGISTRY RECONCILIATION (read-only,
  // honest). rating_tables (legacy resolveRating) and act_rate_versions
  // (actuary engine) are two registries for the same money question
  // (actuary-audit Q2 defect 4) — the "future consolidation ticket" is
  // still open and a forced migration this wave would be the risky kind
  // of scope. What this wave DOES fix is the drift being INVISIBLE: this
  // procedure reports, from real rows, where the registries disagree.
  // Routing authority meanwhile is explicit (pricingRouter.ts): a line
  // that is actuary-managed prices ONLY through the actuary engine.
  reconcileRatingRegistries: actuaryAdminProcedure("manage_rates")
    .query(async () => {
      const db = await requireRealDb();
      const legacy = await db.execute(sql`
        SELECT "productCode", "coverageClass", id, version, status
        FROM rating_tables WHERE status = 'active'
      `);
      const actuary = await db.execute(sql`
        SELECT pl.code AS line, rv.id, rv.version, rv.status
        FROM act_rate_versions rv JOIN act_product_lines pl ON pl.id = rv."productLineId"
        WHERE rv.status = 'approved'
      `);
      const managed = await db.execute(sql`
        SELECT code FROM act_product_lines WHERE "isActive" = true
      `);
      const rows = <T,>(r: unknown): T[] =>
        Array.isArray(r) ? (r as T[]) : (((r as { rows?: T[] }).rows ?? []) as T[]);
      const legacyRows = rows<{ productCode: string | null; coverageClass: string | null; id: number; version: number }>(legacy);
      const actuaryRows = rows<{ line: string; id: number; version: string }>(actuary);
      const managedLines = rows<{ code: string }>(managed).map(r => r.code);

      const approvedLines = new Set(actuaryRows.map(r => r.line));
      return {
        // Managed lines with NO approved actuary version — the Go service
        // fails closed 503 for these until a version is approved (honest:
        // they are managed in name but unrateable today).
        managedWithoutApprovedVersion: managedLines.filter(l => !approvedLines.has(l)),
        // Coverage classes that still price on the LEGACY registry while a
        // mapped actuary line exists — pricingRouter keeps these on the
        // actuary engine for mapped lines, so a legacy table active for
        // the same class is drift to retire, not a live authority.
        legacyActiveForMappedClass: legacyRows.filter(r =>
          r.coverageClass != null &&
          ["motor", "health", "property", "group_life", "annuity", "credit", "micro", "liability"]
            .includes(r.coverageClass)
        ),
        counts: {
          legacyActiveTables: legacyRows.length,
          approvedActuaryVersions: actuaryRows.length,
          managedLines: managedLines.length,
        },
      };
    }),

  listRateVersions: actuaryAdminProcedure("manage_rates")
    .input(z.object({ productLine: productLineSchema.optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireRealDb();
      const rows = await db
        .select({
          id: actRateVersions.id,
          productLineId: actRateVersions.productLineId,
          lineCode: actProductLines.code,
          version: actRateVersions.version,
          status: actRateVersions.status,
          naicomFilingRef: actRateVersions.naicomFilingRef,
          effectiveFrom: actRateVersions.effectiveFrom,
          effectiveTo: actRateVersions.effectiveTo,
          modelRegistryId: actRateVersions.modelRegistryId,
          createdBy: actRateVersions.createdBy,
          approvedBy: actRateVersions.approvedBy,
          approvedAt: actRateVersions.approvedAt,
          createdAt: actRateVersions.createdAt,
        })
        .from(actRateVersions)
        .leftJoin(
          actProductLines,
          eq(actRateVersions.productLineId, actProductLines.id)
        )
        .orderBy(asc(actRateVersions.id))
        .limit(500);
      const filtered = input?.productLine
        ? rows.filter(r => r.lineCode === input.productLine)
        : rows;
      return { versions: filtered, count: filtered.length };
    }),

  listReferralRules: actuaryAdminProcedure("manage_referral_rules")
    .input(z.object({ productLine: productLineSchema.optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireRealDb();
      const rows = await db
        .select({
          id: actReferralRules.id,
          productLineId: actReferralRules.productLineId,
          lineCode: actProductLines.code,
          predicate: actReferralRules.predicate,
          action: actReferralRules.action,
          reasonCode: actReferralRules.reasonCode,
          priority: actReferralRules.priority,
          isActive: actReferralRules.isActive,
          createdAt: actReferralRules.createdAt,
        })
        .from(actReferralRules)
        .leftJoin(
          actProductLines,
          eq(actReferralRules.productLineId, actProductLines.id)
        )
        .orderBy(asc(actReferralRules.priority), asc(actReferralRules.id))
        .limit(500);
      const filtered = input?.productLine
        ? rows.filter(r => r.lineCode === input.productLine)
        : rows;
      return { rules: filtered, count: filtered.length };
    }),

  // ── W28: Model Governance — lifecycle transitions with guards + outbox ─────
  transitionModelStatus: actuaryAdminProcedure("manage_models")
    .input(
      z.object({
        modelId: z.number().int().positive(),
        toStatus: z.enum(["candidate", "validated", "approved", "retired"]),
        validationReportUri: z.string().url().optional(),
        reviewerAttestation: z.string().min(1).optional(),
        reason: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      const [model] = await db
        .select()
        .from(actModelRegistry)
        .where(eq(actModelRegistry.id, input.modelId))
        .limit(1);
      if (!model) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Model ${input.modelId} not found.` });
      }

      const fromStatus = model.status;
      const toStatus = input.toStatus;

      // Guard: valid transitions only
      // candidate → validated → approved → retired
      // Skips are forbidden; retirement from candidate/validated is allowed.
      const validTransitions: Record<string, string[]> = {
        candidate: ["validated", "retired"],
        validated: ["approved", "candidate", "retired"],
        approved: ["retired"],
        retired: [],
      };
      if (!validTransitions[fromStatus]?.includes(toStatus)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Illegal transition ${fromStatus} → ${toStatus}. Valid from ${fromStatus}: ${validTransitions[fromStatus]?.join(", ") ?? "none"}.`,
        });
      }

      // Guard: approved → validated/approved requires validation report
      if ((fromStatus === "validated" && toStatus === "approved") || (fromStatus === "candidate" && toStatus === "approved")) {
        if (!input.validationReportUri) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "approved transition requires a validationReportUri.",
          });
        }
        if (!input.reviewerAttestation) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "approved transition requires a reviewerAttestation.",
          });
        }
      }

      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(actModelRegistry)
          .set({
            status: toStatus,
            validationReportUri: input.validationReportUri ?? model.validationReportUri,
            reviewedBy: ctx.user!.id,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(actModelRegistry.id, input.modelId))
          .returning();

        await tx.insert(actModelLifecycleEvents).values({
          modelRegistryId: input.modelId,
          fromStatus,
          toStatus,
          transitionedBy: ctx.user!.id,
          validationReportUri: input.validationReportUri ?? null,
          reviewerAttestation: input.reviewerAttestation ?? null,
          reason: input.reason ?? null,
        });

        await enqueueOutboxEvent(tx, {
          aggregateId: String(input.modelId),
          aggregateType: "actuarial.model_registry",
          eventType: "actuarial.model_status_changed",
          topic: "actuarial.model_status_changed",
          payload: {
            modelId: input.modelId,
            fromStatus,
            toStatus,
            transitionedBy: ctx.user!.id,
            validationReportUri: input.validationReportUri,
            reason: input.reason,
          },
        });

        return row;
      });

      await audit({
        action: `actuary_model_${fromStatus}_to_${toStatus}`,
        resourceId: String(input.modelId),
        metadata: { fromStatus, toStatus, userId: ctx.user!.id, reason: input.reason },
      });

      return { id: updated.id, fromStatus, toStatus, transitioned: true };
    }),

  listModelLifecycleEvents: actuaryAdminProcedure("manage_models")
    .input(z.object({ modelId: z.number().int().positive().optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireRealDb();
      const rows = await db
        .select()
        .from(actModelLifecycleEvents)
        .where(
          input?.modelId
            ? eq(actModelLifecycleEvents.modelRegistryId, input.modelId)
            : undefined
        )
        .orderBy(asc(actModelLifecycleEvents.createdAt))
        .limit(500);
      return { events: rows, count: rows.length };
    }),

  // ── W28: RBC Factor Version CRUD ───────────────────────────────────────────
  upsertRbcFactorVersion: actuaryAdminProcedure("manage_assumptions")
    .input(
      z.object({
        versionName: z.string().min(1).max(64),
        effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        effectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        underwritingFactor: z.number().min(0).max(1).default(0.30),
        reservingFactor: z.number().min(0).max(1).default(0.25),
        creditFactor: z.number().min(0).max(1).default(0.10),
        marketFactor: z.number().min(0).max(1).default(0.05),
        operationalFactor: z.number().min(0).max(1).default(0.03),
        operationalFloorKobo: z.number().int().min(0).default(50_000_000),
        status: z.enum(["draft", "active", "retired"]).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireRealDb();
      const [existing] = await db
        .select()
        .from(rbcFactorVersions)
        .where(eq(rbcFactorVersions.versionName, input.versionName))
        .limit(1);

      const effFrom = new Date(input.effectiveFrom);
      const effTo = input.effectiveTo ? new Date(input.effectiveTo) : null;

      if (existing) {
        const updated = await db.transaction(async (tx) => {
          const [row] = await tx
            .update(rbcFactorVersions)
            .set({
              effectiveFrom: effFrom,
              effectiveTo: effTo,
              underwritingFactor: String(input.underwritingFactor),
              reservingFactor: String(input.reservingFactor),
              creditFactor: String(input.creditFactor),
              marketFactor: String(input.marketFactor),
              operationalFactor: String(input.operationalFactor),
              operationalFloorKobo: input.operationalFloorKobo,
              status: input.status ?? existing.status,
              updatedAt: new Date(),
            })
            .where(eq(rbcFactorVersions.id, existing.id))
            .returning();

          await enqueueOutboxEvent(tx, {
            aggregateId: String(row.id),
            aggregateType: "actuarial.rbc_factor_version",
            eventType: "actuarial.rbc_factor_version_updated",
            topic: "actuarial.rbc_factor_version",
            payload: {
              versionId: row.id,
              versionName: input.versionName,
              status: input.status ?? existing.status,
            },
          });

          return row;
        });

        await audit({
          action: "actuary_rbc_factor_version_updated",
          resourceId: String(updated.id),
          metadata: { versionName: input.versionName, userId: ctx.user!.id },
        });

        return { id: updated.id, created: false as const };
      }

      const created = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(rbcFactorVersions)
          .values({
            versionName: input.versionName,
            effectiveFrom: effFrom,
            effectiveTo: effTo,
            underwritingFactor: String(input.underwritingFactor),
            reservingFactor: String(input.reservingFactor),
            creditFactor: String(input.creditFactor),
            marketFactor: String(input.marketFactor),
            operationalFactor: String(input.operationalFactor),
            operationalFloorKobo: input.operationalFloorKobo,
            status: input.status ?? "draft",
          })
          .returning();

        await enqueueOutboxEvent(tx, {
          aggregateId: String(row.id),
          aggregateType: "actuarial.rbc_factor_version",
          eventType: "actuarial.rbc_factor_version_created",
          topic: "actuarial.rbc_factor_version",
          payload: {
            versionId: row.id,
            versionName: input.versionName,
            status: input.status ?? "draft",
          },
        });

        return row;
      });

      await audit({
        action: "actuary_rbc_factor_version_created",
        resourceId: String(created.id),
        metadata: { versionName: input.versionName, userId: ctx.user!.id },
      });

      return { id: created.id, created: true as const };
    }),

  listRbcFactorVersions: actuaryAdminProcedure("manage_assumptions")
    .input(z.object({ status: z.enum(["draft", "active", "retired"]).optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireRealDb();
      const rows = await db
        .select()
        .from(rbcFactorVersions)
        .where(input?.status ? eq(rbcFactorVersions.status, input.status) : undefined)
        .orderBy(asc(rbcFactorVersions.id))
        .limit(500);
      return { versions: rows, count: rows.length };
    }),
});
