/**
 * KYB stakeholder provisioning (2026-12-01, W7-C item 3).
 *
 * After a KYB approval (kyb.approve), the business's directors are
 * provisioned from enhanced-kyc-kyb into the platform's kyb_stakeholders
 * table (drizzle/0106_w7c_kyb_stakeholders.sql):
 *
 *   - Source: GET /api/v1/kyc/{customerId} on enhanced-kyc-kyb (directors
 *     array exposed for this purpose in the same wave; stored via
 *     serializer:json since the W7-A B3 fix — REAL data).
 *   - Every stakeholder is sanctions/PEP screened via
 *     screenIndividualStrict: a HIT → screening_status "manual_review"
 *     (NEVER silently cleared); screening UNAVAILABLE → "pending" (retried
 *     on the next provisioning run — fail-closed, never a silent pass).
 *   - Upsert is GUARDED and idempotent, keyed on (business_id, id_number)
 *     (UNIQUE index kyb_stakeholders_biz_idnum_uidx, ON CONFLICT): re-runs
 *     never duplicate rows, and a "pending" re-screen never downgrades an
 *     already-decided row.
 *   - Directors submitted without an ID number are keyed "name:<name>" so
 *     the upsert key is never blank (documented here and in the schema).
 */

import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

import { kybStakeholders } from "../../drizzle/schema";
import { logger } from "../_core/logger";
import { getDb } from "../db";
import { screenIndividualStrict } from "./complianceScreening";

export interface ProvisionedStakeholderSummary {
  businessId: string;
  directorsSeen: number;
  provisioned: number;
  /** screening_status = manual_review (HIT — needs compliance action). */
  flagged: number;
  /** screening_status = pending (screening source down — retry next run). */
  pending: number;
}

interface KybStatusResponse {
  entity_type?: string;
  customer_id?: string;
  company_name?: string;
  status?: string;
  directors?: Array<{
    name?: string;
    id_number?: string;
    date_of_birth?: string;
    nationality?: string;
    pep_match?: boolean;
  }>;
}

function kybServiceConfig(): { baseUrl: string; apiKey: string } {
  const baseUrl =
    process.env.ENHANCED_KYC_URL ?? process.env.KYB_ENGINE_URL ?? "";
  const apiKey = process.env.ENHANCED_KYC_API_KEY ?? "";
  if (!baseUrl || !apiKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "KYB verification service is not configured (ENHANCED_KYC_URL / ENHANCED_KYC_API_KEY) — stakeholder provisioning unavailable (fail-closed)",
    });
  }
  return { baseUrl, apiKey };
}

async function fetchBusinessKyc(customerId: string): Promise<KybStatusResponse> {
  const { baseUrl, apiKey } = kybServiceConfig();
  let res: Response;
  try {
    res = await fetch(
      `${baseUrl}/api/v1/kyc/${encodeURIComponent(customerId)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15000),
      }
    );
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `KYB service unreachable: ${String(err)}`,
    });
  }
  if (res.status === 404) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `no KYB record found for ${customerId}`,
    });
  }
  if (!res.ok) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `KYB service returned HTTP ${res.status}`,
    });
  }
  return (await res.json()) as KybStatusResponse;
}

export async function provisionKybStakeholders(
  businessId: string
): Promise<ProvisionedStakeholderSummary> {
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "database unavailable",
    });
  }

  const kyc = await fetchBusinessKyc(businessId);
  if (kyc.entity_type !== "business") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `KYB record ${businessId} is not a business record`,
    });
  }
  const directors = kyc.directors ?? [];

  const summary: ProvisionedStakeholderSummary = {
    businessId,
    directorsSeen: directors.length,
    provisioned: 0,
    flagged: 0,
    pending: 0,
  };

  for (const director of directors) {
    const name = (director.name ?? "").trim();
    if (!name) continue; // anonymous row — nothing attributable to provision
    const idNumber =
      (director.id_number ?? "").trim() || `name:${name.toLowerCase()}`;

    // ── sanctions/PEP screening (fail-closed) ────────────────────────────
    let screeningStatus: "clear" | "manual_review" | "pending";
    let screeningRef: string | null = null;
    let pepFlag = director.pep_match === true;
    const screening = await screenIndividualStrict({
      fullName: name,
      dateOfBirth: director.date_of_birth || undefined,
      nationality: director.nationality || undefined,
      idNumber: director.id_number || undefined,
    });
    if (screening.status === "unavailable") {
      // Never silently clear — stays pending for the next run.
      screeningStatus = "pending";
      summary.pending++;
    } else if (!screening.result.passed) {
      screeningStatus = "manual_review";
      screeningRef = screening.result.referenceId ?? null;
      if ((screening.result.matchType ?? "").toLowerCase().includes("pep")) {
        pepFlag = true;
      }
      summary.flagged++;
    } else {
      screeningStatus = "clear";
    }

    // ── guarded idempotent upsert keyed (business_id, id_number) ─────────
    const [scoped] = await db
      .select({
        id: kybStakeholders.id,
        screeningStatus: kybStakeholders.screeningStatus,
      })
      .from(kybStakeholders)
      .where(
        and(
          eq(kybStakeholders.businessId, businessId),
          eq(kybStakeholders.idNumber, idNumber)
        )
      )
      .limit(1);

    if (!scoped) {
      await db.insert(kybStakeholders).values({
        businessId,
        name,
        role: "director",
        idNumber,
        pepFlag,
        screeningStatus,
        screeningRef,
      });
      summary.provisioned++;
    } else {
      // Re-run: refresh identity fields always; refresh the screening
      // outcome ONLY when the new screen actually decided something — a
      // "pending" re-screen must not downgrade a decided row.
      await db
        .update(kybStakeholders)
        .set({
          name,
          role: "director",
          pepFlag: pepFlag || scoped.screeningStatus === "manual_review",
          ...(screeningStatus !== "pending"
            ? { screeningStatus, screeningRef }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(kybStakeholders.id, scoped.id));
      summary.provisioned++;
    }
  }

  logger.info(
    { ...summary },
    "[KYB] stakeholder provisioning complete"
  );
  return summary;
}
