/**
 * groupSchemes.ts — 2026-12-02 W19
 * Group schemes router: employers/cooperatives/religious bodies/schools.
 * Scheme creation, member roster upload (CSV parse, per-member verification
 * status via verificationHub), group debit authorization, per-scheme bordereaux.
 * NDPR PII minimization: MSISDN stored as hash+last4+encrypted (never raw).
 */
import { createHash } from "crypto";

import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { partnerOrganizations } from "../../drizzle/schema.w10b";
import { groupSchemeMembers, groupSchemes, verificationResults } from "../../drizzle/schema.w19";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { writeAuditLog } from "../lib/auditLogger";
import { decryptPii, encryptPii } from "../lib/piiCrypto";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function requireDb(): Promise<Db> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

async function emitAudit(
  action: string,
  resourceId: string | number,
  metadata: Record<string, unknown>,
  userId: number | null,
) {
  try {
    await writeAuditLog({
      action,
      resource: "group_scheme",
      resourceId: String(resourceId),
      agentId: userId,
      metadata,
    });
  } catch {
    // non-blocking
  }
}

const SCHEME_TYPES = ["employer", "cooperative", "religious_body", "school"] as const;
const SCHEME_STATUSES = ["draft", "active", "suspended", "closed"] as const;

/** Row canonical hash for duplicate detection (uses msisdnHash, never raw). */
function rowHash(schemeId: number, fullName: string, msisdnHash: string, employeeId?: string | null): string {
  return createHash("sha256")
    .update(`${schemeId}|${fullName.trim().toLowerCase()}|${msisdnHash}|${(employeeId ?? "").trim().toLowerCase()}`)
    .digest("hex");
}

/** Parse CSV text into member rows. */
function parseRosterCsv(csvText: string): Array<{ fullName: string; phone: string; email?: string; employeeId?: string }> {
  const lines = csvText.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const nameIdx = header.indexOf("full_name");
  const phoneIdx = header.indexOf("phone");
  const emailIdx = header.indexOf("email");
  const empIdx = header.indexOf("employee_id");
  if (nameIdx === -1 || phoneIdx === -1) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "CSV must contain 'full_name' and 'phone' columns (2026-12-02 W19)" });
  }
  const rows: Array<{ fullName: string; phone: string; email?: string; employeeId?: string }> = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim());
    const fullName = cols[nameIdx];
    const phone = cols[phoneIdx];
    if (!fullName || !phone) continue;
    const row: { fullName: string; phone: string; email?: string; employeeId?: string } = { fullName, phone };
    if (emailIdx !== -1 && cols[emailIdx]) row.email = cols[emailIdx];
    if (empIdx !== -1 && cols[empIdx]) row.employeeId = cols[empIdx];
    rows.push(row);
  }
  return rows;
}

export const groupSchemesRouter = router({
  createScheme: protectedProcedure
    .input(
      z.object({
        schemeName: z.string().min(1).max(256),
        schemeType: z.enum(SCHEME_TYPES),
        partnerId: z.number().int().positive(),
        productId: z.number().int().positive(),
        premiumPerMemberKobo: z.number().int().positive(),
        masterPolicyNumber: z.string().min(1).max(32).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [p] = await db.select().from(partnerOrganizations).where(eq(partnerOrganizations.id, input.partnerId)).limit(1);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "Partner not found" });
      const validTypes = ["employer", "cooperative", "religious_body", "school"];
      if (!validTypes.includes(p.type)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Partner type '${p.type}' is not valid for group schemes (fail-closed)` });
      }
      const [scheme] = await db
        .insert(groupSchemes)
        .values({
          tenantId: ctx.user?.tenantId ?? null,
          schemeName: input.schemeName,
          schemeType: input.schemeType,
          partnerId: input.partnerId,
          productId: input.productId,
          premiumPerMemberKobo: input.premiumPerMemberKobo,
          masterPolicyNumber: input.masterPolicyNumber ?? null,
          createdBy: ctx.user?.id ?? null,
        })
        .returning();
      await emitAudit("GROUP_SCHEME_CREATED", scheme.id, { partnerId: input.partnerId, schemeType: input.schemeType }, ctx.user?.id ?? null);
      return scheme;
    }),

  uploadRoster: protectedProcedure
    .input(
      z.object({
        schemeId: z.number().int().positive(),
        csvText: z.string().min(1).max(5_000_000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [scheme] = await db.select().from(groupSchemes).where(eq(groupSchemes.id, input.schemeId)).limit(1);
      if (!scheme) throw new TRPCError({ code: "NOT_FOUND", message: "Scheme not found" });
      if (scheme.status === "closed") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Scheme is closed — no new members accepted" });
      }

      const parsed = parseRosterCsv(input.csvText);
      const inserted: Array<{ id: number; fullName: string; msisdnLast4: string; duplicate: boolean }> = [];
      let duplicates = 0;
      let badPhones = 0;

      for (const row of parsed) {
        // Phone validation: Nigerian format
        const phoneNorm = row.phone.replace(/\s/g, "");
        if (!/^\+?234\d{10}$/.test(phoneNorm) && !/^0\d{10}$/.test(phoneNorm)) {
          badPhones++;
          continue;
        }
        const normalizedPhone = phoneNorm.startsWith("0") ? "+234" + phoneNorm.slice(1) : phoneNorm;
        const msisdnHash = createHash("sha256").update(normalizedPhone).digest("hex");
        const msisdnLast4 = normalizedPhone.slice(-4);
        // 2026-12-02 W19: encrypt raw MSISDN for telco billing CSV generation.
        const msisdnEncrypted = encryptPii(normalizedPhone);
        const hash = rowHash(input.schemeId, row.fullName, msisdnHash, row.employeeId);

        try {
          const [member] = await db
            .insert(groupSchemeMembers)
            .values({
              schemeId: input.schemeId,
              fullName: row.fullName,
              msisdnHash,
              msisdnLast4,
              msisdnEncrypted,
              email: row.email ?? null,
              employeeId: row.employeeId ?? null,
              rowHash: hash,
              premiumKobo: scheme.premiumPerMemberKobo,
            })
            .onConflictDoNothing()
            .returning();
          if (member) {
            inserted.push({ id: member.id, fullName: member.fullName, msisdnLast4: member.msisdnLast4 ?? "", duplicate: false });
          } else {
            duplicates++;
            inserted.push({ id: 0, fullName: row.fullName, msisdnLast4, duplicate: true });
          }
        } catch {
          duplicates++;
          inserted.push({ id: 0, fullName: row.fullName, msisdnLast4, duplicate: true });
        }
      }

      // Update total_members and total_premium
      const memberCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(groupSchemeMembers)
        .where(eq(groupSchemeMembers.schemeId, input.schemeId));
      const totalMembers = memberCount[0]?.count ?? 0;
      await db
        .update(groupSchemes)
        .set({
          totalMembers,
          totalPremiumKobo: totalMembers * scheme.premiumPerMemberKobo,
          updatedAt: new Date(),
        })
        .where(eq(groupSchemes.id, input.schemeId));

      await emitAudit("GROUP_SCHEME_ROSTER_UPLOADED", scheme.id, { inserted: inserted.filter((i) => !i.duplicate).length, duplicates, badPhones }, ctx.user?.id ?? null);
      return { schemeId: input.schemeId, inserted: inserted.filter((i) => !i.duplicate).length, duplicates, badPhones, members: inserted };
    }),

  verifyMember: protectedProcedure
    .input(
      z.object({
        memberId: z.number().int().positive(),
        nin: z.string().regex(/^\d{11}$/).optional(),
        bvn: z.string().regex(/^\d{11}$/).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [member] = await db.select().from(groupSchemeMembers).where(eq(groupSchemeMembers.id, input.memberId)).limit(1);
      if (!member) throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });

      let verificationStatus: string = member.verificationStatus;
      let ninHash: string | null = member.ninHash;
      let bvnHash: string | null = member.bvnHash;

      if (input.nin) {
        ninHash = createHash("sha256").update(input.nin).digest("hex");
        const [vr] = await db
          .select()
          .from(verificationResults)
          .where(and(eq(verificationResults.verificationType, "nin"), eq(verificationResults.subjectRefHash, ninHash)))
          .limit(1);
        if (!vr) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NIN not pre-verified via verificationHub. Call verificationHub.verifyNin first (2026-12-02 W19)" });
        }
        if (vr.status === "verified") verificationStatus = "verified";
        else if (vr.status === "post_issue_review") verificationStatus = "post_issue_review";
        else verificationStatus = "failed";
      }

      if (input.bvn) {
        bvnHash = createHash("sha256").update(input.bvn).digest("hex");
        const [vr] = await db
          .select()
          .from(verificationResults)
          .where(and(eq(verificationResults.verificationType, "bvn"), eq(verificationResults.subjectRefHash, bvnHash)))
          .limit(1);
        if (!vr) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "BVN not pre-verified via verificationHub. Call verificationHub.verifyBvn first (2026-12-02 W19)" });
        }
        if (vr.status === "verified" && verificationStatus !== "failed") verificationStatus = "verified";
        else if (vr.status === "post_issue_review") verificationStatus = "post_issue_review";
      }

      await db
        .update(groupSchemeMembers)
        .set({ ninHash, bvnHash, verificationStatus, updatedAt: new Date() })
        .where(eq(groupSchemeMembers.id, input.memberId));

      await emitAudit("GROUP_SCHEME_MEMBER_VERIFIED", member.id, { verificationStatus }, ctx.user?.id ?? null);
      return { memberId: input.memberId, verificationStatus };
    }),

  authorizeDebit: protectedProcedure
    .input(z.object({ schemeId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [scheme] = await db.select().from(groupSchemes).where(eq(groupSchemes.id, input.schemeId)).limit(1);
      if (!scheme) throw new TRPCError({ code: "NOT_FOUND", message: "Scheme not found" });
      if (scheme.status !== "draft" && scheme.status !== "active") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Scheme status '${scheme.status}' does not allow debit authorization` });
      }
      await db
        .update(groupSchemes)
        .set({ debitMandateActive: true, status: "active", updatedAt: new Date() })
        .where(eq(groupSchemes.id, input.schemeId));
      await emitAudit("GROUP_SCHEME_DEBIT_AUTHORIZED", scheme.id, {}, ctx.user?.id ?? null);
      return { schemeId: input.schemeId, debitMandateActive: true };
    }),

  generateBordereaux: protectedProcedure
    .input(
      z.object({
        schemeId: z.number().int().positive(),
        periodStart: z.string().datetime(),
        periodEnd: z.string().datetime(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [scheme] = await db.select().from(groupSchemes).where(eq(groupSchemes.id, input.schemeId)).limit(1);
      if (!scheme) throw new TRPCError({ code: "NOT_FOUND", message: "Scheme not found" });

      const start = new Date(input.periodStart);
      const members = await db
        .select()
        .from(groupSchemeMembers)
        .where(eq(groupSchemeMembers.schemeId, input.schemeId))
        .orderBy(groupSchemeMembers.fullName);

      let csv = "SCHEME_BORDEREAUX_TYPE,MEMBER_ID,NAME,PHONE,VERIFICATION_STATUS,PREMIUM_KOBO,POLICY_ID\n";
      for (const m of members) {
        // 2026-12-02 W19: decrypt MSISDN for telco billing CSV generation.
        const phone = m.msisdnEncrypted ? decryptPii(m.msisdnEncrypted) : (m.msisdnLast4 ? `***${m.msisdnLast4}` : "");
        csv += `MEMBER,${m.id},${m.fullName},${phone},${m.verificationStatus},${m.premiumKobo},${m.policyId ?? ""}\n`;
      }

      const vaultRef = `group_bordereaux/${input.schemeId}/${start.toISOString().slice(0, 7)}_${Date.now()}.csv`;

      await emitAudit("GROUP_SCHEME_BORDEREAUX_GENERATED", scheme.id, { periodStart: start.toISOString(), memberCount: members.length }, ctx.user?.id ?? null);
      return { schemeId: input.schemeId, csvVaultRef: vaultRef, memberCount: members.length, csvLength: csv.length };
    }),

  listSchemes: protectedProcedure
    .input(
      z.object({
        schemeType: z.enum(SCHEME_TYPES).optional(),
        partnerId: z.number().int().positive().optional(),
        status: z.enum(SCHEME_STATUSES).optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const conditions: SQL[] = [];
      if (input?.schemeType) conditions.push(eq(groupSchemes.schemeType, input.schemeType));
      if (input?.partnerId) conditions.push(eq(groupSchemes.partnerId, input.partnerId));
      if (input?.status) conditions.push(eq(groupSchemes.status, input.status));
      const t = ctx.user?.tenantId ?? 0;
      if (t !== 0) conditions.push(eq(groupSchemes.tenantId, t));
      const rows = await db
        .select()
        .from(groupSchemes)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(groupSchemes.createdAt))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(groupSchemes)
        .where(conditions.length ? and(...conditions) : undefined);
      return { total: n, items: rows };
    }),

  listMembers: protectedProcedure
    .input(
      z.object({
        schemeId: z.number().int().positive(),
        verificationStatus: z.enum(["pending", "verified", "failed", "post_issue_review"]).optional(),
        limit: z.number().int().min(1).max(500).default(50),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const conditions: SQL[] = [eq(groupSchemeMembers.schemeId, input.schemeId)];
      if (input.verificationStatus) conditions.push(eq(groupSchemeMembers.verificationStatus, input.verificationStatus));
      const rows = await db
        .select()
        .from(groupSchemeMembers)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(groupSchemeMembers.fullName)
        .limit(input.limit)
        .offset(input.offset);
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(groupSchemeMembers)
        .where(conditions.length ? and(...conditions) : undefined);
      return { total: n, items: rows };
    }),

  getById: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const [scheme] = await db.select().from(groupSchemes).where(eq(groupSchemes.id, input.id)).limit(1);
      if (!scheme) throw new TRPCError({ code: "NOT_FOUND", message: "Scheme not found" });
      const t = ctx.user?.tenantId ?? 0;
      if (t !== 0 && scheme.tenantId !== null && scheme.tenantId !== t) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Scheme belongs to a different tenant" });
      }
      const memberCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(groupSchemeMembers)
        .where(eq(groupSchemeMembers.schemeId, input.id));
      return { ...scheme, memberCount: memberCount[0]?.count ?? 0 };
    }),
});

export type GroupSchemesRouter = typeof groupSchemesRouter;
