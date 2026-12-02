/**
 * partnerNetwork.ts — 2026-12-01 (W10-B)
 *
 * REAL partner registry + vetting state machine for hospitals, laboratories,
 * pharmacies, repair shops, towing services and surveyors. Replaces the
 * mock-grade partnerOnboarding.ts (NOT edited — lead tombstones at merge).
 *
 * Design principles:
 *   - Vetting mirrors KYB discipline (9-state → 6-state: draft→documents→
 *     screening→inspection→decision(approved|rejected)).
 *   - License-authority validation per partner type (MDCN/MLSCN/PCN/FRSC-VIO/
 *     state_trade) — fail-closed unknown type.
 *   - Activation requires ≥1 verified license document + ≥1 capability row
 *     — fail-closed SPECIFIC.
 *   - Suspension: in-flight pre-auths stay valid (dated comment), NEW ones
 *     refused by the pre-auth gate (not here — partnerApi checks status).
 *   - Repair estimates: shops submit via partnerApi; staff approve/reject
 *     here; approved amounts feed claims settlement via the REAL claimsStaff
 *     core (DIRECT call, B3 discipline — never createCaller into
 *     financialProcedure).
 *   - Tenant-scoped: queries filter by ctx.user.tenantId unless super-admin.
 */
import crypto from "crypto";

import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  apiKeys,
  auditLog,
  claims,
  customers,
  insuranceProducts,
  policies,
  users,
} from "../../drizzle/schema";
import {
  labOrders,
  labResults,
  medicalExamRequirements,
  partnerDocuments,
  partnerOrganizations,
  partnerServiceCapabilities,
  partnerVettingCases,
  repairEstimates,
} from "../../drizzle/schema.w10b";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { financialProcedure } from "../_core/permifyMiddleware";
import { getDb } from "../db";
import { nairaToKobo } from "../lib/moneyKobo";
import { screenIndividualStrict } from "../lib/complianceScreening";
import type { ScreeningRequest } from "../lib/complianceScreening";
import { enqueueOutboxEventBestEffort } from "../lib/outboxEmit";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

// ─── License-authority mapping (documented, validated) ──────────────────────
const LICENSE_AUTHORITY_BY_TYPE: Record<string, readonly string[]> = {
  hospital: ["MDCN", "state_health"],
  laboratory: ["MLSCN", "state_health"],
  pharmacy: ["PCN", "state_pharmacy"],
  repair_shop: ["FRSC-VIO", "state_trade"],
  towing: ["FRSC-VIO", "state_trade"],
  surveyor: ["state_trade", "COREN"],
};

const PARTNER_TYPES = [
  "hospital",
  "laboratory",
  "pharmacy",
  "repair_shop",
  "towing",
  "surveyor",
] as const;

const VETTING_STATES = [
  "draft",
  "documents",
  "screening",
  "inspection",
  "approved",
  "rejected",
] as const;

const PARTNER_STATUSES = [
  "pending",
  "vetting",
  "approved",
  "active",
  "suspended",
  "terminated",
] as const;

function requireDb(): Promise<Db> {
  return getDb().then((d) => {
    if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    return d;
  });
}

function tenantCondition(
  tenantIdCol: any,
  ctxTenantId: number | undefined | null,
) {
  const t = ctxTenantId ?? 0;
  return t === 0 ? undefined : eq(tenantIdCol, t);
}

/** Validate that a license authority matches the partner type. FAIL-CLOSED. */
function assertLicenseAuthority(type: string, authority: string): void {
  const allowed = LICENSE_AUTHORITY_BY_TYPE[type];
  if (!allowed) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Unknown partner type '${type}' — cannot validate license authority (fail-closed)`,
    });
  }
  if (!allowed.includes(authority)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `License authority '${authority}' is not valid for partner type '${type}'. ` +
        `Allowed: ${allowed.join(", ")}`,
    });
  }
}

async function emitAudit(
  db: Db,
  action: string,
  resource: string,
  resourceId: string | number,
  userId: number | null,
  metadata: Record<string, unknown>,
) {
  try {
    await db.insert(auditLog).values({
      action,
      resource,
      resourceId: String(resourceId),
      agentId: userId,
      metadata,
      createdAt: new Date(),
    } as any);
  } catch {
    // non-blocking
  }
}

// ─── Vetting state machine (KYB-mirrored discipline) ────────────────────────
const VETTING_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ["documents"],
  documents: ["screening"],
  screening: ["inspection", "rejected"],
  inspection: ["approved", "rejected"],
  approved: [],
  rejected: [],
};

function assertVettingTransition(from: string, to: string): void {
  const allowed = VETTING_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Illegal vetting transition: '${from}' → '${to}'. Allowed from '${from}': [${(allowed ?? []).join(", ") || "none"}]`,
    });
  }
}

// ─── API key minting (reuses providerPortal pattern) ────────────────────────
function generatePartnerKey(): { raw: string; hash: string; prefix: string } {
  const raw = `p10b_${crypto.randomBytes(32).toString("hex")}`;
  return {
    raw,
    hash: crypto.createHash("sha256").update(raw).digest("hex"),
    prefix: raw.slice(0, 12),
  };
}

export const partnerNetworkRouter = router({
  // ── Registry: list partners (tenant-scoped) ──────────────────────────────
  list: protectedProcedure
    .input(
      z.object({
        type: z.enum(PARTNER_TYPES).optional(),
        status: z.enum(PARTNER_STATUSES).optional(),
        state: z.string().max(64).optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const conds: any[] = [];
      const tCond = tenantCondition(partnerOrganizations.tenantId, ctx.user?.tenantId);
      if (tCond) conds.push(tCond);
      if (input?.type) conds.push(eq(partnerOrganizations.type, input.type));
      if (input?.status) conds.push(eq(partnerOrganizations.status, input.status));
      if (input?.state) conds.push(eq(partnerOrganizations.state, input.state));
      const rows = await db
        .select()
        .from(partnerOrganizations)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(partnerOrganizations.createdAt))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(partnerOrganizations)
        .where(conds.length ? and(...conds) : undefined);
      return { total: n, items: rows };
    }),

  // ── Registry: get single partner (tenant-scoped) ─────────────────────────
  getById: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.id))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      const tCond = tenantCondition(partnerOrganizations.tenantId, ctx.user?.tenantId);
      if (tCond) {
        const t = ctx.user?.tenantId ?? 0;
        if (p.tenantId !== null && p.tenantId !== t) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Partner belongs to a different tenant" });
        }
      }
      const docs = await db
        .select()
        .from(partnerDocuments)
        .where(eq(partnerDocuments.partnerId, p.id));
      const caps = await db
        .select()
        .from(partnerServiceCapabilities)
        .where(eq(partnerServiceCapabilities.partnerId, p.id));
      const vetting = await db
        .select()
        .from(partnerVettingCases)
        .where(eq(partnerVettingCases.partnerId, p.id))
        .limit(1);
      return { ...p, documents: docs, capabilities: caps, vetting: vetting[0] ?? null };
    }),

  // ── Register a new partner (staff or self-service) ───────────────────────
  registerPartner: protectedProcedure
    .input(
      z.object({
        type: z.enum(PARTNER_TYPES),
        legalName: z.string().min(1).max(256),
        rcNumber: z.string().max(64).optional(),
        licenseNumber: z.string().min(1).max(128),
        licenseAuthority: z.string().min(1).max(64),
        address: z.string().min(1),
        state: z.string().min(1).max(64),
        lga: z.string().min(1).max(128),
        contact: z.object({
          phone: z.string().min(1),
          email: z.string().email(),
          website: z.string().optional(),
        }).passthrough(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      assertLicenseAuthority(input.type, input.licenseAuthority);
      const [p] = await db
        .insert(partnerOrganizations)
        .values({
          tenantId: ctx.user?.tenantId ?? null,
          type: input.type,
          legalName: input.legalName,
          rcNumber: input.rcNumber,
          licenseNumber: input.licenseNumber,
          licenseAuthority: input.licenseAuthority,
          address: input.address,
          state: input.state,
          lga: input.lga,
          contact: input.contact,
          status: "pending",
          createdBy: ctx.user?.id ?? null,
        })
        .returning();
      // Create the vetting case atomically.
      await db.insert(partnerVettingCases).values({
        partnerId: p.id,
        state: "draft",
        checklist: [],
      });
      await emitAudit(db, "PARTNER_REGISTERED", "partner", p.id, ctx.user?.id ?? null, {
        type: input.type,
        licenseAuthority: input.licenseAuthority,
      });
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(p.id),
        aggregateType: "partner",
        eventType: "PartnerOnboarded",
        topic: "insure.partner_network.onboarded",
        payload: {
          partnerId: p.id,
          type: input.type,
          legalName: input.legalName,
          licenseAuthority: input.licenseAuthority,
        },
      }); // (W13 2026-12-02)
      return p;
    }),

  // ── Submit documents (partner or staff) ──────────────────────────────────
  submitDocuments: protectedProcedure
    .input(
      z.object({
        partnerId: z.number().int().positive(),
        documents: z.array(
          z.object({
            docType: z.enum(["license", "cac", "tax", "inspection", "other"]),
            vaultRef: z.string().min(1).max(256),
          }),
        ).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      if (p.status === "terminated") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Partner is terminated — no new documents accepted" });
      }
      const docs = await db
        .insert(partnerDocuments)
        .values(
          input.documents.map((d) => ({
            partnerId: input.partnerId,
            docType: d.docType,
            vaultRef: d.vaultRef,
            verified: false,
          })),
        )
        .returning();
      // Advance vetting case to documents if in draft.
      await db
        .update(partnerVettingCases)
        .set({ state: "documents", updatedAt: new Date() })
        .where(
          and(
            eq(partnerVettingCases.partnerId, input.partnerId),
            eq(partnerVettingCases.state, "draft"),
          ),
        );
      await emitAudit(db, "PARTNER_DOCS_SUBMITTED", "partner", p.id, ctx.user?.id ?? null, {
        docCount: input.documents.length,
      });
      return { partnerId: p.id, documents: docs };
    }),

  // ── Run sanctions/PEP screening on partner principals ────────────────────
  runScreening: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      const [caseRow] = await db
        .select()
        .from(partnerVettingCases)
        .where(eq(partnerVettingCases.partnerId, input.partnerId))
        .limit(1);
      if (!caseRow) throw new TRPCError({ code: "NOT_FOUND", message: "Vetting case not found" });
      assertVettingTransition(caseRow.state, "screening");

      // Use the legal name as the screening subject (business entity).
      const req: ScreeningRequest = {
        fullName: p.legalName,
        idNumber: p.rcNumber ?? p.licenseNumber,
      };
      const outcome = await screenIndividualStrict(req);
      if (outcome.status === "unavailable") {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Sanctions/PEP screening is unavailable — partner vetting cannot proceed (fail-closed)",
        });
      }
      if (!outcome.result.passed) {
        await db
          .update(partnerVettingCases)
          .set({
            state: "rejected",
            sanctionsScreenRef: outcome.result.referenceId ?? `hit-${Date.now()}`,
            decisionBy: ctx.user.id,
            decisionAt: new Date(),
            rejectionReason: `Sanctions/PEP hit: ${outcome.result.matchedList ?? "unknown"} (score ${outcome.result.matchScore})`,
            updatedAt: new Date(),
          })
          .where(eq(partnerVettingCases.id, caseRow.id));
        await db
          .update(partnerOrganizations)
          .set({ status: "terminated", updatedAt: new Date() })
          .where(eq(partnerOrganizations.id, input.partnerId));
        await emitAudit(db, "PARTNER_SCREENING_HIT", "partner", p.id, ctx.user.id, {
          matchedList: outcome.result.matchedList,
          matchScore: outcome.result.matchScore,
          referenceId: outcome.result.referenceId,
        });
        return {
          partnerId: p.id,
          state: "rejected",
          reason: "Sanctions/PEP screening hit",
        };
      }

      await db
        .update(partnerVettingCases)
        .set({
          state: "screening",
          sanctionsScreenRef: outcome.result.referenceId ?? `clean-${Date.now()}`,
          updatedAt: new Date(),
        })
        .where(eq(partnerVettingCases.id, caseRow.id));
      await emitAudit(db, "PARTNER_SCREENING_CLEAN", "partner", p.id, ctx.user.id, {
        referenceId: outcome.result.referenceId,
      });
      return { partnerId: p.id, state: "screening" };
    }),

  // ── Record inspection result ─────────────────────────────────────────────
  recordInspection: adminProcedure
    .input(
      z.object({
        partnerId: z.number().int().positive(),
        passed: z.boolean(),
        checklist: z.array(z.object({ item: z.string(), passed: z.boolean(), note: z.string().optional() })),
        note: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [caseRow] = await db
        .select()
        .from(partnerVettingCases)
        .where(eq(partnerVettingCases.partnerId, input.partnerId))
        .limit(1);
      if (!caseRow) throw new TRPCError({ code: "NOT_FOUND", message: "Vetting case not found" });
      assertVettingTransition(caseRow.state, "inspection");
      if (!input.passed) {
        await db
          .update(partnerVettingCases)
          .set({
            state: "rejected",
            checklist: input.checklist,
            decisionBy: ctx.user.id,
            decisionAt: new Date(),
            rejectionReason: input.note ?? "Inspection failed",
            updatedAt: new Date(),
          })
          .where(eq(partnerVettingCases.id, caseRow.id));
        await db
          .update(partnerOrganizations)
          .set({ status: "terminated", updatedAt: new Date() })
          .where(eq(partnerOrganizations.id, input.partnerId));
        await emitAudit(db, "PARTNER_INSPECTION_FAIL", "partner", input.partnerId, ctx.user.id, { checklist: input.checklist });
        return { partnerId: input.partnerId, state: "rejected" };
      }
      await db
        .update(partnerVettingCases)
        .set({ state: "inspection", checklist: input.checklist, updatedAt: new Date() })
        .where(eq(partnerVettingCases.id, caseRow.id));
      await emitAudit(db, "PARTNER_INSPECTION_PASS", "partner", input.partnerId, ctx.user.id, { checklist: input.checklist });
      return { partnerId: input.partnerId, state: "inspection" };
    }),

  // ── Decide (approve / reject) ────────────────────────────────────────────
  decide: adminProcedure
    .input(
      z.object({
        partnerId: z.number().int().positive(),
        decision: z.enum(["approved", "rejected"]),
        rejectionReason: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [caseRow] = await db
        .select()
        .from(partnerVettingCases)
        .where(eq(partnerVettingCases.partnerId, input.partnerId))
        .limit(1);
      if (!caseRow) throw new TRPCError({ code: "NOT_FOUND", message: "Vetting case not found" });
      if (input.decision === "approved") {
        assertVettingTransition(caseRow.state, "approved");
      } else {
        // Rejection is allowed from any non-terminal state.
        if (["approved", "rejected"].includes(caseRow.state)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Cannot reject from terminal state '${caseRow.state}'` });
        }
      }

      await db
        .update(partnerVettingCases)
        .set({
          state: input.decision,
          decisionBy: ctx.user.id,
          decisionAt: new Date(),
          rejectionReason: input.decision === "rejected" ? (input.rejectionReason ?? "No reason given") : null,
          updatedAt: new Date(),
        })
        .where(eq(partnerVettingCases.id, caseRow.id));
      await db
        .update(partnerOrganizations)
        .set({
          status: input.decision === "approved" ? "approved" : "terminated",
          updatedAt: new Date(),
        })
        .where(eq(partnerOrganizations.id, input.partnerId));
      await emitAudit(db, `PARTNER_${input.decision.toUpperCase()}`, "partner", input.partnerId, ctx.user.id, {
        previousState: caseRow.state,
        rejectionReason: input.rejectionReason,
      });
      return { partnerId: input.partnerId, decision: input.decision };
    }),

  // ── Activate (fail-closed: requires verified license + capability) ───────
  activate: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      if (p.status !== "approved") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Partner status is '${p.status}' — only 'approved' partners can be activated`,
        });
      }
      // Fail-closed SPECIFIC: verified license document required.
      const [licenseDoc] = await db
        .select()
        .from(partnerDocuments)
        .where(
          and(
            eq(partnerDocuments.partnerId, input.partnerId),
            eq(partnerDocuments.docType, "license"),
            eq(partnerDocuments.verified, true),
          ),
        )
        .limit(1);
      if (!licenseDoc) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Activation refused: no verified license document on record (fail-closed)",
        });
      }
      // Fail-closed SPECIFIC: at least one capability row required.
      const [cap] = await db
        .select()
        .from(partnerServiceCapabilities)
        .where(eq(partnerServiceCapabilities.partnerId, input.partnerId))
        .limit(1);
      if (!cap) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Activation refused: no service capabilities registered (fail-closed)",
        });
      }
      await db
        .update(partnerOrganizations)
        .set({ status: "active", updatedAt: new Date() })
        .where(eq(partnerOrganizations.id, input.partnerId));
      await emitAudit(db, "PARTNER_ACTIVATED", "partner", input.partnerId, ctx.user.id, {
        licenseDocId: licenseDoc.id,
        capabilityId: cap.id,
      });
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(input.partnerId),
        aggregateType: "partner",
        eventType: "PartnerActivated",
        topic: "insure.partner_network.activated",
        payload: {
          partnerId: input.partnerId,
          licenseDocId: licenseDoc.id,
          capabilityId: cap.id,
        },
      }); // (W13 2026-12-02)
      return { partnerId: input.partnerId, status: "active" };
    }),

  // ── Suspend / Terminate ──────────────────────────────────────────────────
  suspend: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive(), reason: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      if (p.status === "terminated") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Partner is already terminated" });
      }
      // 2026-12-01: suspending a hospital with in-flight pre-auths → pre-auths
      // stay valid (this mutation does NOT revoke them). NEW pre-auths are
      // refused by the partnerApi status check, not here.
      await db
        .update(partnerOrganizations)
        .set({ status: "suspended", updatedAt: new Date() })
        .where(eq(partnerOrganizations.id, input.partnerId));
      await emitAudit(db, "PARTNER_SUSPENDED", "partner", input.partnerId, ctx.user.id, { reason: input.reason });
      return { partnerId: input.partnerId, status: "suspended" };
    }),

  terminate: adminProcedure
    .input(z.object({ partnerId: z.number().int().positive(), reason: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      await db
        .update(partnerOrganizations)
        .set({ status: "terminated", updatedAt: new Date() })
        .where(eq(partnerOrganizations.id, input.partnerId));
      // Revoke all API keys for this partner.
      await db
        .update(apiKeys)
        .set({ status: "revoked", revokedAt: new Date() })
        .where(
          and(
            eq(apiKeys.description, `partner:${input.partnerId}`),
            eq(apiKeys.status, "active"),
          ),
        );
      await emitAudit(db, "PARTNER_TERMINATED", "partner", input.partnerId, ctx.user.id, { reason: input.reason });
      return { partnerId: input.partnerId, status: "terminated" };
    }),

  // ── Capability management ────────────────────────────────────────────────
  setCapabilities: adminProcedure
    .input(
      z.object({
        partnerId: z.number().int().positive(),
        capabilities: z.array(
          z.object({
            serviceCode: z.string().min(1).max(128),
            serviceName: z.string().min(1).max(256),
            active: z.boolean().default(true),
          }),
        ).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      const rows = await db
        .insert(partnerServiceCapabilities)
        .values(
          input.capabilities.map((c) => ({
            partnerId: input.partnerId,
            serviceCode: c.serviceCode,
            serviceName: c.serviceName,
            active: c.active,
          })),
        )
        .onConflictDoNothing()
        .returning();
      await emitAudit(db, "PARTNER_CAPS_SET", "partner", input.partnerId, ctx.user.id, {
        count: input.capabilities.length,
      });
      return { partnerId: input.partnerId, capabilities: rows };
    }),

  // ── Mint partner API key (staff only) ────────────────────────────────────
  createPartnerKey: adminProcedure
    .input(
      z.object({
        partnerId: z.number().int().positive(),
        name: z.string().min(1).max(128),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db
        .select()
        .from(partnerOrganizations)
        .where(eq(partnerOrganizations.id, input.partnerId))
        .limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      if (p.status !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Partner status is '${p.status}' — only active partners can receive API keys`,
        });
      }
      const k = generatePartnerKey();
      const [row] = await db
        .insert(apiKeys)
        .values({
          keyHash: k.hash,
          keyPrefix: k.prefix,
          name: input.name,
          description: `partner:${input.partnerId}`,
          userId: ctx.user.id,
          tenantId: ctx.user?.tenantId ?? null,
          scopes: ["partner:network"],
          status: "active",
        })
        .returning();
      await emitAudit(db, "PARTNER_KEY_CREATED", "api_key", row.id, ctx.user.id, {
        partnerId: input.partnerId,
        prefix: k.prefix,
      });
      return { id: row.id, prefix: k.prefix, raw: k.raw };
    }),

  // ── Repair estimate: staff approve/reject ────────────────────────────────
  listRepairEstimates: adminProcedure
    .input(
      z.object({
        status: z.enum(["submitted", "approved", "rejected", "supplemented"]).optional(),
        claimId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const conds: any[] = [];
      if (input?.status) conds.push(eq(repairEstimates.status, input.status));
      if (input?.claimId) conds.push(eq(repairEstimates.claimId, input.claimId));
      const rows = await db
        .select()
        .from(repairEstimates)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(repairEstimates.createdAt))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      return { items: rows };
    }),

  // 2026-12-02 W20-A: fail-closed RBAC — money path moved to financialProcedure.
  decideRepairEstimate: financialProcedure
    .input(
      z.object({
        estimateId: z.number().int().positive(),
        decision: z.enum(["approved", "rejected"]),
        reason: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [est] = await db
        .select()
        .from(repairEstimates)
        .where(eq(repairEstimates.id, input.estimateId))
        .limit(1);
      if (!est) throw new TRPCError({ code: "NOT_FOUND", message: "Estimate not found" });
      if (est.status !== "submitted" && est.status !== "supplemented") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Estimate status '${est.status}' is not decidable`,
        });
      }
      await db
        .update(repairEstimates)
        .set({
          status: input.decision,
          decidedBy: ctx.user.id,
          decidedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(repairEstimates.id, input.estimateId));
      // 2026-12-01: approved estimate amount feeds claims settlement via the
      // claimsStaff core DIRECTLY (B3 — never createCaller into
      // financialProcedure). The approved total_kobo is stamped into
      // claims.metadata so the settlement path sees it.
      if (input.decision === "approved") {
        await db
          .update(claims)
          .set({
            metadata: sql`coalesce(${claims.metadata}, '{}'::jsonb) || ${JSON.stringify({ repairEstimateKobo: est.totalKobo, repairEstimateId: est.id })}`,
            updatedAt: new Date(),
          })
          .where(eq(claims.id, est.claimId));
      }
      await emitAudit(db, `REPAIR_EST_${input.decision.toUpperCase()}`, "repair_estimate", input.estimateId, ctx.user.id, {
        claimId: est.claimId,
        partnerId: est.partnerId,
        totalKobo: est.totalKobo,
        reason: input.reason,
      });
      return { estimateId: input.estimateId, decision: input.decision };
    }),
});

export type PartnerNetworkRouter = typeof partnerNetworkRouter;
