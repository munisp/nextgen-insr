/**
 * partner360.ts — 2026-12-05 (W47b): DEEP Partner360 — a single-partner
 * 360° profile aggregated from REAL tables only. Mirrors the W47a
 * customer360.deepProfile contract: every section is counts/rows from the
 * live store, nothing fabricated.
 *
 * Sections:
 *   organization (partner_organizations row — legal name, license, state,
 *     status),
 *   vetting (partner_vetting_cases — state, sanctions ref, decision),
 *   documents (partner_documents — total + verified counts),
 *   capabilities (partner_service_capabilities — active service list),
 *   clinicalOps (lab_orders + lab_results counts — health partners),
 *   mandates (bank_mandates + wallet_mandates counts by status — W19),
 *   bordereaux (bordereaux_runs count — collections evidence).
 *
 * Authz: adminProcedure (staff tool) + audit row (who viewed which
 * partner, when). Fail-closed: no DB → INTERNAL_SERVER_ERROR; unknown
 * partner → NOT_FOUND (non-enumerating).
 */
import { TRPCError } from "@trpc/server";
import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { auditLog } from "../../drizzle/schema";
import {
  labOrders,
  labResults,
  partnerDocuments,
  partnerOrganizations,
  partnerServiceCapabilities,
  partnerVettingCases,
} from "../../drizzle/schema.w10b";
import {
  bankMandates,
  bordereauxRuns,
  walletMandates,
} from "../../drizzle/schema.w19";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function requireDb(): Promise<Db> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

async function countWhere(db: Db, table: never, where: never): Promise<number> {
  const rows = await (db.select({ value: count() }).from(table).where(where) as never as Promise<
    Array<{ value: number | string }>
  >);
  return Number(rows[0]?.value ?? 0);
}

export const partner360Router = router({
  deepProfile: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = await requireDb();

      const [org] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!org) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      }

      const [vetting] = await db
        .select({
          state: partnerVettingCases.state,
          sanctionsScreenRef: partnerVettingCases.sanctionsScreenRef,
          decisionBy: partnerVettingCases.decisionBy,
          decisionAt: partnerVettingCases.decisionAt,
          rejectionReason: partnerVettingCases.rejectionReason,
        })
        .from(partnerVettingCases)
        .where(eq(partnerVettingCases.partnerId, input.partnerId))
        .limit(1);

      const docsTotal = await countWhere(db, partnerDocuments as never, eq(partnerDocuments.partnerId, input.partnerId) as never);
      const docsVerified = await countWhere(
        db,
        partnerDocuments as never,
        and(eq(partnerDocuments.partnerId, input.partnerId), eq(partnerDocuments.verified, true)) as never
      );
      const capabilities = await db
        .select({
          serviceCode: partnerServiceCapabilities.serviceCode,
          serviceName: partnerServiceCapabilities.serviceName,
          active: partnerServiceCapabilities.active,
        })
        .from(partnerServiceCapabilities)
        .where(eq(partnerServiceCapabilities.partnerId, input.partnerId))
        .limit(200);

      // lab_orders keys the partner as lab_partner_id; lab_results link via
      // order_id — count results through the partner's orders (bounded 1k).
      const labOrderCount = await countWhere(db, labOrders as never, eq(labOrders.labPartnerId, input.partnerId) as never);
      const labOrderIds = await db
        .select({ id: labOrders.id })
        .from(labOrders)
        .where(eq(labOrders.labPartnerId, input.partnerId))
        .limit(1000);
      const orderIds = labOrderIds.map((r) => r.id);
      const labResultCount =
        orderIds.length === 0
          ? 0
          : await countWhere(db, labResults as never, inArray(labResults.orderId, orderIds) as never);

      const bankMandateRows = await db
        .select({ status: bankMandates.status, value: count() })
        .from(bankMandates)
        .where(eq(bankMandates.partnerId, input.partnerId))
        .groupBy(bankMandates.status);
      const walletMandateRows = await db
        .select({ status: walletMandates.status, value: count() })
        .from(walletMandates)
        .where(eq(walletMandates.partnerId, input.partnerId))
        .groupBy(walletMandates.status);
      const bordereauxCount = await countWhere(db, bordereauxRuns as never, eq(bordereauxRuns.partnerId, input.partnerId) as never);

      try {
        await db.insert(auditLog).values({
          action: "PARTNER360_VIEWED",
          resource: "partner",
          resourceId: String(input.partnerId),
          agentId: ctx.user?.id ?? null,
          metadata: { viewer: ctx.user?.id ?? null, partnerId: input.partnerId },
          createdAt: new Date(),
        });
      } catch (err) {
        console.error("[partner360-LOUD] audit insert failed:", err);
      }

      return {
        organization: {
          id: org.id,
          type: org.type,
          legalName: org.legalName,
          rcNumber: org.rcNumber,
          licenseNumber: org.licenseNumber,
          licenseAuthority: org.licenseAuthority,
          state: org.state,
          lga: org.lga,
          status: org.status,
          vettingCaseId: org.vettingCaseId,
          createdAt: org.createdAt,
        },
        vetting: vetting ?? null,
        documents: { total: docsTotal, verified: docsVerified },
        capabilities: {
          active: capabilities.filter((c) => c.active).length,
          items: capabilities,
        },
        clinicalOps: { labOrderCount, labResultCount },
        mandates: {
          bankByStatus: bankMandateRows.map((r) => ({ status: r.status, count: Number(r.value) })),
          walletByStatus: walletMandateRows.map((r) => ({ status: r.status, count: Number(r.value) })),
        },
        bordereaux: { runsCount: bordereauxCount },
      };
    }),
});
