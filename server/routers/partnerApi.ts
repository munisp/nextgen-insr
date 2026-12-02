/**
 * partnerApi.ts — 2026-12-01 (W10-B)
 *
 * API-key partner surface. Mirrors providerPortal.ts's REAL pattern:
 *   - resolveApiKey: SHA-256 of raw key against the api_keys table,
 *     scope="partner:network", status="active".
 *   - Foreign access → NOT_FOUND (never leak partner existence) + audit row.
 *   - No createCaller into financialProcedure — all business logic is in
 *     this router or delegated to internal modules (B3 discipline).
 */
import crypto from "crypto";

import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { apiKeys, auditLog, claims } from "../../drizzle/schema";
import {
  labOrders,
  labResults,
  partnerOrganizations,
  partnerServiceCapabilities,
  repairEstimates,
} from "../../drizzle/schema.w10b";
import { publicProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { nairaToKobo } from "../lib/moneyKobo";
import { permifyCheck } from "../_core/permify";
import { enqueueOutboxEventBestEffort } from "../lib/outboxEmit";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function requireDb(): Promise<Db> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

/**
 * Resolve an x-api-key header to a partner row. Returns null when:
 *   - key format is wrong
 *   - hash mismatch
 *   - scope is not partner:network
 *   - key is revoked/expired
 *   - partner is not active
 *
 * On null, the caller MUST respond with NOT_FOUND (never leak).
 */
async function resolvePartnerApiKey(
  db: Db,
  rawKey: string,
): Promise<{ partnerId: number; keyId: number } | null> {
  if (!rawKey || !rawKey.startsWith("p10b_")) return null;
  const hash = crypto.createHash("sha256").update(rawKey).digest("hex");
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, hash), eq(apiKeys.status, "active")))
    .limit(1);
  if (!key) return null;
  if (!key.scopes || !key.scopes.includes("partner:network")) return null;
  const partnerId = Number(key.description?.replace("partner:", ""));
  if (!Number.isFinite(partnerId)) return null;
  const [p] = await db
    .select()
    .from(partnerOrganizations)
    .where(eq(partnerOrganizations.id, partnerId))
    .limit(1);
  if (!p || p.status !== "active") return null;
  return { partnerId, keyId: key.id };
}

/** Log foreign access attempts (even on NOT_FOUND). */
async function emitPartnerAudit(
  db: Db,
  action: string,
  partnerId: number | null,
  keyId: number | null,
  metadata: Record<string, unknown>,
) {
  try {
    await db.insert(auditLog).values({
      action,
      resource: "partner_api",
      resourceId: partnerId != null ? String(partnerId) : "unknown",
      agentId: keyId,
      metadata,
      createdAt: new Date(),
    } as any);
  } catch {
    // non-blocking
  }
}

/**
 * Extracts x-api-key from headers. The header name must match the one
 * documented in the partner onboarding flow (p10b_<hex>).
 */
function getApiKeyFromHeaders(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers["x-api-key"];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

export const partnerApiRouter = router({
  // ── Health / identity probe ──────────────────────────────────────────────
  me: publicProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const rawKey = getApiKeyFromHeaders(ctx.req?.headers ?? {});
    if (!rawKey) throw new TRPCError({ code: "UNAUTHORIZED", message: "Missing x-api-key" });
    const resolved = await resolvePartnerApiKey(db, rawKey);
    if (!resolved) {
      await emitPartnerAudit(db, "PARTNER_API_DENY", null, null, { reason: "key_unresolvable" });
      throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
    }
    const [p] = await db
      .select()
      .from(partnerOrganizations)
      .where(eq(partnerOrganizations.id, resolved.partnerId))
      .limit(1);
    const caps = await db
      .select()
      .from(partnerServiceCapabilities)
      .where(
        and(
          eq(partnerServiceCapabilities.partnerId, resolved.partnerId),
          eq(partnerServiceCapabilities.active, true),
        ),
      );
    return {
      partnerId: resolved.partnerId,
      legalName: p?.legalName ?? null,
      type: p?.type ?? null,
      capabilities: caps.map((c) => c.serviceCode),
    };
  }),

  // ── Laboratory: submit results for a lab order ───────────────────────────
  submitLabResults: publicProcedure
    .input(
      z.object({
        orderId: z.number().int().positive(),
        resultSummary: z.array(
          z.object({
            testCode: z.string().min(1),
            flag: z.enum(["normal", "abnormal", "critical"]),
            vaultRef: z.string().min(1),
          }),
        ).min(1),
        documentVaultRef: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const rawKey = getApiKeyFromHeaders(ctx.req?.headers ?? {});
      if (!rawKey) throw new TRPCError({ code: "UNAUTHORIZED", message: "Missing x-api-key" });
      const resolved = await resolvePartnerApiKey(db, rawKey);
      if (!resolved) {
        await emitPartnerAudit(db, "PARTNER_API_DENY", null, null, { reason: "key_unresolvable" });
        throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      }
      // Foreign access check: the lab order must be assigned to THIS partner.
      const [order] = await db
        .select()
        .from(labOrders)
        .where(
          and(
            eq(labOrders.id, input.orderId),
            eq(labOrders.labPartnerId, resolved.partnerId),
          ),
        )
        .limit(1);
      if (!order) {
        await emitPartnerAudit(db, "PARTNER_API_FOREIGN", resolved.partnerId, resolved.keyId, {
          orderId: input.orderId,
        });
        throw new TRPCError({ code: "NOT_FOUND", message: "Lab order not found" });
      }
      if (order.status !== "issued" && order.status !== "scheduled") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Lab order status '${order.status}' does not accept results`,
        });
      }
      // NDPR minimization: store structured flags + vault refs only; no
      // diagnosis payload is persisted in the JSONB column.
      const [result] = await db
        .insert(labResults)
        .values({
          orderId: input.orderId,
          resultSummary: input.resultSummary,
          documentVaultRef: input.documentVaultRef ?? null,
          verified: false,
        })
        .onConflictDoNothing()
        .returning();
      if (!result) {
        // Already submitted — idempotent.
        const [existing] = await db
          .select()
          .from(labResults)
          .where(eq(labResults.orderId, input.orderId))
          .limit(1);
        return { orderId: input.orderId, resultId: existing.id, replayed: true };
      }
      await db
        .update(labOrders)
        .set({ status: "completed", updatedAt: new Date() })
        .where(eq(labOrders.id, input.orderId));
      await emitPartnerAudit(db, "PARTNER_LAB_RESULT_SUBMITTED", resolved.partnerId, resolved.keyId, {
        orderId: input.orderId,
        resultId: result.id,
        testCodes: input.resultSummary.map((r) => r.testCode),
      });
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(result.id),
        aggregateType: "lab_result",
        eventType: "LabResultsSubmitted",
        topic: "insure.partner_api.lab_results_submitted",
        payload: {
          orderId: input.orderId,
          resultId: result.id,
          partnerId: resolved.partnerId,
          testCodes: input.resultSummary.map((r) => r.testCode),
        },
      }); // (W13 2026-12-02)
      return { orderId: input.orderId, resultId: result.id, replayed: false };
    }),

  // ── Repair shop: submit estimate for a claim ─────────────────────────────
  submitRepairEstimate: publicProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        items: z.array(
          z.object({
            partName: z.string().min(1),
            labourKobo: z.number().int().min(0),
            partKobo: z.number().int().min(0),
          }),
        ).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const rawKey = getApiKeyFromHeaders(ctx.req?.headers ?? {});
      if (!rawKey) throw new TRPCError({ code: "UNAUTHORIZED", message: "Missing x-api-key" });
      const resolved = await resolvePartnerApiKey(db, rawKey);
      if (!resolved) {
        await emitPartnerAudit(db, "PARTNER_API_DENY", null, null, { reason: "key_unresolvable" });
        throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      }
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, resolved.partnerId))
        .limit(1);
      if (!p || p.type !== "repair_shop") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only repair shops can submit repair estimates",
        });
      }
      const [claim] = await db
        .select()
        .from(claims)
        .where(eq(claims.id, input.claimId))
        .limit(1);
      if (!claim) {
        await emitPartnerAudit(db, "PARTNER_API_FOREIGN", resolved.partnerId, resolved.keyId, {
          claimId: input.claimId,
        });
        throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      }
      // Verify the partner has the repair_estimates capability.
      const [cap] = await db
        .select()
        .from(partnerServiceCapabilities)
        .where(
          and(
            eq(partnerServiceCapabilities.partnerId, resolved.partnerId),
            eq(partnerServiceCapabilities.serviceCode, "repair_estimates"),
            eq(partnerServiceCapabilities.active, true),
          ),
        )
        .limit(1);
      if (!cap) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Partner does not have the 'repair_estimates' capability",
        });
      }
      const totalKobo = input.items.reduce((s, it) => s + it.labourKobo + it.partKobo, 0);
      const [est] = await db
        .insert(repairEstimates)
        .values({
          claimId: input.claimId,
          partnerId: resolved.partnerId,
          items: input.items,
          totalKobo,
          status: "submitted",
        })
        .returning();
      await emitPartnerAudit(db, "PARTNER_REPAIR_EST_SUBMITTED", resolved.partnerId, resolved.keyId, {
        claimId: input.claimId,
        estimateId: est.id,
        totalKobo,
      });
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(est.id),
        aggregateType: "repair_estimate",
        eventType: "RepairEstimateSubmitted",
        topic: "insure.partner_api.repair_estimate_submitted",
        payload: {
          claimId: input.claimId,
          partnerId: resolved.partnerId,
          totalKobo,
          itemCount: input.items.length,
        },
      }); // (W13 2026-12-02)
      return { estimateId: est.id, totalKobo };
    }),

  // ── List my lab orders (for the authenticated partner) ───────────────────
  myLabOrders: publicProcedure
    .input(
      z.object({
        status: z.enum(["issued", "scheduled", "completed", "verified", "expired", "rejected"]).optional(),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const rawKey = getApiKeyFromHeaders(ctx.req?.headers ?? {});
      if (!rawKey) throw new TRPCError({ code: "UNAUTHORIZED", message: "Missing x-api-key" });
      const resolved = await resolvePartnerApiKey(db, rawKey);
      if (!resolved) {
        await emitPartnerAudit(db, "PARTNER_API_DENY", null, null, { reason: "key_unresolvable" });
        throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      }
      const conds: any[] = [eq(labOrders.labPartnerId, resolved.partnerId)];
      if (input?.status) conds.push(eq(labOrders.status, input.status));
      const rows = await db
        .select()
        .from(labOrders)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(labOrders.createdAt))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      return { items: rows };
    }),
});

export type PartnerApiRouter = typeof partnerApiRouter;
