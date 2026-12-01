/**
 * KYB (Know Your Business) Router — repointed 2026-12-01 (W7-A).
 *
 * BEFORE: every procedure proxied to three PHANTOM services — a "Go KYB
 * engine" on :8130, a "Rust risk engine" on :8131 and a "Python analytics"
 * service on :8132 — none of which exist anywhere in this repo (verified by
 * filesystem + port grep; helm maps 8130/8131 to unrelated security
 * services). Every mutation therefore failed with SERVICE_UNAVAILABLE at
 * runtime, while the REAL KYB implementation (enhanced-kyc-kyb, Go, default
 * port 8121 — CAC RC-number + TIN registry verification, director PEP
 * screening, all fail-loud) sat orphaned with no TS caller.
 *
 * NOW:
 *  - KYB submission/status/approval proxy to enhanced-kyc-kyb
 *    (/api/v1/kyc/business, /api/v1/kyc/{customerId},
 *    /api/v1/kyc/business/{customerId}/approve|reject) using the SAME
 *    ENHANCED_KYC_URL / ENHANCED_KYC_API_KEY configuration and fail-closed
 *    discipline as journey-activities.ts / memberIdentity.ts. KYB_ENGINE_URL
 *    is honoured as a legacy alias for the base URL only.
 *  - PEP/sanctions screening runs through the in-repo
 *    server/lib/complianceScreening.ts (external compliance API or local
 *    OFAC SDN list) in STRICT mode — a screening outage fails closed
 *    (SERVICE_UNAVAILABLE / pending), never a silent pass.
 *  - approve/reject are compliance decisions: adminProcedure (role=admin +
 *    Permify admin_access — the codebase's staff gate), full audit metadata,
 *    and the Go service enforces the state machine fail-closed (only
 *    under_review → verified/rejected; pending/submitted ≠ approvable).
 *
 * REMOVED procedures (no real backend exists — an honest removal, not a
 * silent 503; no client callers exist, verified 2026-12-01):
 *  - listVerifications, uploadDocument, screenUBOs, assessRisk
 *    (phantom "Go KYB engine" :8130 endpoints)
 *  - screenAML                          (phantom "Rust risk engine" :8131)
 *  - detectFraud, complianceReport, analyticsDashboard, lakehouseETL
 *    (phantom "Python analytics" :8132)
 * Director PEP screening now happens INSIDE enhanced-kyc-kyb at submission
 * (fail-loud), UBO sanctions/PEP screening happens in startVerification
 * below, and the submission response carries the service-computed
 * risk_level.
 *
 * Procedures:
 *  kyb.startVerification     — initiate KYB verification for a business
 *  kyb.getVerification       — get verification status by customer_id
 *  kyb.approve               — compliance approval (admin-gated, audited)
 *  kyb.reject                — compliance rejection with reason (admin-gated, audited)
 *  kyb.screenPEP             — PEP screening via in-repo compliance screening
 *  kyb.screenSanctions       — sanctions screening via in-repo compliance screening
 *  kyb.healthCheck           — enhanced-kyc-kyb health
 */

import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { logger } from "../_core/logger";
import { router, protectedProcedure, adminProcedure } from "../_core/trpc.js";
import { writeAuditLog } from "../db.js";
import {
  screenIndividualStrict,
  type ScreeningRequest,
} from "../lib/complianceScreening.js";
import { provisionKybStakeholders } from "../lib/stakeholderProvisioning.js";

// ─── Service configuration (lazy, fail-closed) ──────────────────────────────
// No fabricated default URL: an unconfigured KYB service is an honest
// PRECONDITION_FAILED, identical discipline to the individual-KYC callers
// (journey-activities.ts callEnhancedKycVerify).

function kybServiceConfig(): { baseUrl: string; apiKey: string } {
  const baseUrl =
    process.env.ENHANCED_KYC_URL ?? process.env.KYB_ENGINE_URL ?? "";
  const apiKey = process.env.ENHANCED_KYC_API_KEY ?? "";
  return { baseUrl, apiKey };
}

function requireKybServiceConfig(): { baseUrl: string; apiKey: string } {
  const { baseUrl, apiKey } = kybServiceConfig();
  if (!baseUrl || !apiKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "KYB verification service is not configured (ENHANCED_KYC_URL / ENHANCED_KYC_API_KEY) — KYB is unavailable (fail-closed)",
    });
  }
  return { baseUrl, apiKey };
}

// ─── HTTP helper (typed failures — never a silent null) ─────────────────────

async function callKybService<T = any>(
  path: string,
  opts: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {}
): Promise<T> {
  const { baseUrl, apiKey } = requireKybServiceConfig();
  const { method = "GET", body, timeoutMs = 15000 } = opts;
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    logger.warn(`[KYB] ${method} ${path} transport failure: ` + String(err));
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "KYB service unreachable — please retry",
    });
  }
  if (res.status === 404) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "KYB verification not found",
    });
  }
  if (res.status === 409) {
    const text = await res.text().catch(() => "");
    throw new TRPCError({
      code: "CONFLICT",
      message:
        text ||
        "KYB record is not in a reviewable state — only under_review records can be decided",
    });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    logger.warn(`[KYB] ${method} ${path} returned ${res.status}: ${text}`);
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `KYB service returned HTTP ${res.status}`,
    });
  }
  return (await res.json()) as T;
}

// ─── Zod schemas ─────────────────────────────────────────────────────────────

const businessTypeSchema = z.enum([
  "corporation",
  "llc",
  "partnership",
  "sole_proprietorship",
  "non_profit",
  "trust",
]);

const addressSchema = z
  .object({
    street: z.string(),
    city: z.string(),
    state: z.string(),
    zip_code: z.string().optional(),
    country: z.string().default("Nigeria"),
  })
  .optional();

const beneficialOwnerSchema = z.object({
  first_name: z.string().min(1),
  last_name: z.string().min(1),
  date_of_birth: z.string().optional(),
  nationality: z.string().default("Nigeria"),
  ownership_percentage: z.number().min(0).max(100),
  position: z.string().optional(),
  bvn: z.string().length(11).optional(),
  nin: z.string().optional(),
});

const businessDocumentSchema = z.object({
  doc_type: z.enum([
    "cac_certificate",
    "tin_certificate",
    "utility_bill",
    "bank_statement",
    "memart",
    "board_resolution",
    "id_card",
    "passport",
    "bvn_verification",
    "scuml_certificate",
    "cbn_license",
  ]),
  number: z.string().optional(),
  issuer: z.string().optional(),
  expiry: z.string().optional(),
});

// ─── Router ──────────────────────────────────────────────────────────────────

export const kybRouter = router({
  // ── Start KYB Verification ─────────────────────────────────────────────────

  startVerification: protectedProcedure
    .input(
      z.object({
        business_name: z.string().min(2).max(256),
        business_type: businessTypeSchema.default("llc"),
        registration_number: z.string().optional(),
        tax_id: z.string().optional(),
        incorporation_country: z.string().default("Nigeria"),
        incorporation_state: z.string().optional(),
        business_address: addressSchema,
        phone: z.string().optional(),
        email: z.string().email().optional(),
        industry: z.string().optional(),
        annual_revenue: z.number().nonnegative().optional(),
        employee_count: z.number().int().nonnegative().optional(),
        beneficial_owners: z.array(beneficialOwnerSchema).optional(),
        documents: z.array(businessDocumentSchema).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // 2026-12-01 (W7-A): sanctions/PEP screening of every beneficial owner
      // BEFORE the submission is recorded — an unresolved hit blocks the
      // submission and a screening outage fails closed (never silently pass).
      const owners = input.beneficial_owners ?? [];
      for (const owner of owners) {
        const screeningReq: ScreeningRequest = {
          fullName: `${owner.first_name} ${owner.last_name}`,
          dateOfBirth: owner.date_of_birth,
          nationality: owner.nationality,
          idNumber: owner.bvn ?? owner.nin,
        };
        const outcome = await screenIndividualStrict(screeningReq);
        if (outcome.status === "unavailable") {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message:
              "Sanctions/PEP screening is unavailable — KYB submission cannot proceed (fail-closed). Retry when the screening source recovers.",
          });
        }
        if (!outcome.result.passed) {
          await writeAuditLog({
            agentId: 0,
            action: "kyb_ubo_screening_hit",
            resource: "kyb_verification",
            resourceId: input.business_name,
            status: "failure",
            metadata: {
              agentCode: "system",
              submittedByUserId: ctx.user.id,
              uboName: screeningReq.fullName,
              matchedList: outcome.result.matchedList ?? "unknown",
              matchScore: outcome.result.matchScore,
              referenceId: outcome.result.referenceId,
            },
          });
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "A beneficial owner matched a sanctions/PEP list — this KYB submission requires compliance review and cannot be completed self-service",
          });
        }
      }

      // Map to the enhanced-kyc-kyb VerificationRequest shape. Directors are
      // PEP-screened by the Go service at submission (fail-loud when the PEP
      // provider is unconfigured).
      const result = await callKybService<{
        customer_id: string;
        status: string;
        cac_verified: boolean;
        tin_verified: boolean;
        directors_screened: number;
        pep_screened: boolean;
        risk_level: string;
        expires_at: string;
      }>(
        "/api/v1/kyc/business",
        {
          method: "POST",
          timeoutMs: 30000,
          body: {
            type: "business",
            company_name: input.business_name,
            rc_number: input.registration_number ?? "",
            tin: input.tax_id ?? "",
            industry: input.industry ?? "",
            address: input.business_address
              ? [
                  input.business_address.street,
                  input.business_address.city,
                  input.business_address.state,
                  input.business_address.country,
                ]
                  .filter(Boolean)
                  .join(", ")
              : "",
            phone: input.phone ?? "",
            email: input.email ?? "",
            directors: owners.map(o => ({
              name: `${o.first_name} ${o.last_name}`,
              id_number: o.bvn ?? o.nin ?? "",
              date_of_birth: o.date_of_birth ?? "",
              nationality: o.nationality,
            })),
            documents: (input.documents ?? []).map(d => ({
              doc_type: d.doc_type,
              number: d.number ?? "",
              issuer: d.issuer ?? "",
              expiry: d.expiry ?? "",
            })),
          },
        }
      );

      await writeAuditLog({
        agentId: 0,
        action: "kyb_verification_started",
        resource: "kyb_verification",
        resourceId: result.customer_id || "unknown",
        status: "success",
        metadata: {
          agentCode: "system",
          submittedByUserId: ctx.user.id,
          business_name: input.business_name,
          business_type: input.business_type,
          uboCount: owners.length,
        },
      });

      // pending ≠ approved: the record starts its life under_review and only
      // a compliance decision (kyb.approve) can move it to verified.
      return result;
    }),

  // ── Get Verification Status ────────────────────────────────────────────────

  getVerification: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      return callKybService(`/api/v1/kyc/${encodeURIComponent(input.id)}`);
    }),

  // ── Approve Verification (compliance decision) ─────────────────────────────

  approve: adminProcedure
    .input(
      z.object({
        verification_id: z.string(),
        notes: z.string().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await callKybService(
        `/api/v1/kyc/business/${encodeURIComponent(input.verification_id)}/approve`,
        {
          method: "POST",
          body: {
            actor_id: String(ctx.user.id),
            reason: input.notes ?? "",
          },
        }
      );

      await writeAuditLog({
        agentId: 0,
        action: "kyb_verification_approved",
        resource: "kyb_verification",
        resourceId: input.verification_id,
        status: "success",
        metadata: {
          agentCode: "system",
          approvedByUserId: ctx.user.id,
          approvedByEmail: ctx.user.email ?? null,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        },
      });

      // 2026-12-01 (W7-C item 3): provision the business's directors as
      // KYB stakeholder records (idempotent upsert keyed
      // (business_id, id_number), each sanctions/PEP screened fail-closed).
      // The approval itself is already committed upstream, so a
      // provisioning failure is surfaced as an honest warning, never
      // silently swallowed.
      let stakeholders: unknown;
      try {
        stakeholders = await provisionKybStakeholders(input.verification_id);
      } catch (err) {
        logger.error(
          `[KYB] stakeholder provisioning failed for ${input.verification_id}: ` +
            String(err)
        );
        stakeholders = {
          warning: `stakeholder provisioning failed: ${String(err)}`,
        };
      }

      return { ...result, stakeholders };
    }),

  // ── Reject Verification (compliance decision, reason required) ─────────────

  reject: adminProcedure
    .input(
      z.object({
        verification_id: z.string(),
        reason: z.string().min(5),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await callKybService(
        `/api/v1/kyc/business/${encodeURIComponent(input.verification_id)}/reject`,
        {
          method: "POST",
          body: { actor_id: String(ctx.user.id), reason: input.reason },
        }
      );

      await writeAuditLog({
        agentId: 0,
        action: "kyb_verification_rejected",
        resource: "kyb_verification",
        resourceId: input.verification_id,
        status: "success",
        metadata: {
          agentCode: "system",
          rejectedByUserId: ctx.user.id,
          rejectedByEmail: ctx.user.email ?? null,
          reason: input.reason,
        },
      });

      return result;
    }),

  // ── PEP Screening (in-repo compliance screening, strict) ──────────────────

  screenPEP: adminProcedure
    .input(
      z.object({
        first_name: z.string().min(1),
        last_name: z.string().min(1),
        nationality: z.string().default("Nigeria"),
        date_of_birth: z.string().optional(),
        bvn: z.string().optional(),
        nin: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const outcome = await screenIndividualStrict({
        fullName: `${input.first_name} ${input.last_name}`,
        dateOfBirth: input.date_of_birth,
        nationality: input.nationality,
        idNumber: input.bvn ?? input.nin,
      });
      if (outcome.status === "unavailable") {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message:
            "PEP/sanctions screening is unavailable (fail-closed): " +
            outcome.reason,
        });
      }
      return outcome.result;
    }),

  // ── Sanctions Screening (in-repo compliance screening, strict) ────────────

  screenSanctions: adminProcedure
    .input(
      z.object({
        entity_name: z.string().min(1),
        entity_type: z.enum(["individual", "business"]),
        country: z.string().optional(),
        aliases: z.array(z.string()).optional(),
        registration_number: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const outcome = await screenIndividualStrict({
        fullName: input.entity_name,
        nationality: input.country,
        idNumber: input.registration_number,
      });
      if (outcome.status === "unavailable") {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message:
            "Sanctions screening is unavailable (fail-closed): " +
            outcome.reason,
        });
      }
      return outcome.result;
    }),

  // ── Service Health Check ───────────────────────────────────────────────────

  healthCheck: adminProcedure.query(async () => {
    const { baseUrl, apiKey } = kybServiceConfig();
    if (!baseUrl || !apiKey) {
      return {
        kyb_service: {
          status: "unconfigured" as const,
          detail:
            "ENHANCED_KYC_URL / ENHANCED_KYC_API_KEY not set — KYB unavailable (fail-closed)",
        },
      };
    }
    try {
      const res = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return {
        kyb_service: res.ok
          ? { status: "healthy" as const, ...body }
          : { status: "unavailable" as const, httpStatus: res.status },
      };
    } catch (err) {
      return {
        kyb_service: { status: "unavailable" as const, detail: String(err) },
      };
    }
  }),
});
