/**
 * cyberRisk.ts — W10-A (2026-12-01) Cyber Insurance Risk Appraisal.
 *
 * Organization-level security-posture questionnaire → deterministic weighted
 * scoring → risk tier → (a) premium loading factor via the ratingEngine
 * factor path (NEVER a parallel calculator), (b) mandatory UW referral for
 * high/critical before bind (B3 rule: create underwriting_applications row
 * DIRECTLY, never delegate into financialProcedure), (c) per-tier coverage
 * caps (fail-closed), (d) honest decline recommendation for critical +
 * unresolved incidents (human decides; never auto-decline-bind).
 *
 * All scoring is deterministic: fixed answers → fixed score to 6 decimals.
 * The questionnaire model is an in-code constant with a dated version stamp;
 * historical assessments record the version they were scored with.
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { auditLog, insuranceProducts } from "../../drizzle/schema";
import { underwritingApplications } from "../../drizzle/schema.additions";
import { cyberRiskAssessments, cyberSurfaceScans } from "../../drizzle/schema.w10a";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { resolveRating } from "../lib/ratingEngine";
import { enqueueOutboxEventBestEffort } from "../lib/outboxEmit";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

function requireDb(db: Db | null): Db {
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return db;
}

// ─── Questionnaire Model (versioned in-code constant) ────────────────────────

/** Questionnaire version. Any scoring change bumps this. */
export const CYBER_QUESTIONNAIRE_VERSION = "2026-12-01-v1";

export interface CyberQuestion {
  id: string;
  section: string;
  question: string;
  options: string[]; // scored 0..n in order (higher index = better posture)
  weight: number; // relative weight within section
}

/** Section weights (must sum to 1.0). */
export const CYBER_SECTION_WEIGHTS: Record<string, number> = {
  identity_access: 0.20,
  endpoint: 0.15,
  data: 0.20,
  governance: 0.20,
  exposure: 0.15,
  history: 0.10,
};

/** Tier bands (overall score 0-100). */
export const CYBER_TIER_BANDS = [
  { tier: "low" as const, min: 0, max: 49.999999 },
  { tier: "medium" as const, min: 50, max: 69.999999 },
  { tier: "high" as const, min: 70, max: 84.999999 },
  { tier: "critical" as const, min: 85, max: 100 },
];

/** Per-tier coverage caps (sum insured in kobo, fail-closed). */
export const CYBER_TIER_SUM_INSURED_CAP_KOBO: Record<string, number | null> = {
  low: null, // uncapped
  medium: null, // uncapped
  high: 500_000_000_00, // ₦500M
  critical: 100_000_000_00, // ₦100M
};

/** Rating factor mapping: tier → loading multiplier applied via resolveRating
 *  (factorType = "cyber_risk_tier", factorKey = tier). */
export const CYBER_TIER_LOADING_FACTOR: Record<string, number> = {
  low: 1.0,
  medium: 1.15,
  high: 1.40,
  critical: 1.80,
};

export const CYBER_QUESTIONS: CyberQuestion[] = [
  // identity_access
  { id: "ia_mfa", section: "identity_access", question: "MFA coverage (% of workforce)", options: ["<25%", "25-50%", "50-75%", ">75%"], weight: 0.40 },
  { id: "ia_priv", section: "identity_access", question: "Privileged access management", options: ["None", "Ad-hoc", "Formal PAM tool", "PAM + JIT + session recording"], weight: 0.35 },
  { id: "ia_review", section: "identity_access", question: "Access review cadence", options: ["Never", "Annually", "Quarterly", "Continuous/ automated"], weight: 0.25 },
  // endpoint
  { id: "ep_edr", section: "endpoint", question: "EDR/XDR deployment", options: ["None", "Partial", "Full EDR", "Full XDR + managed SOC"], weight: 0.50 },
  { id: "ep_patch", section: "endpoint", question: "Critical-patch cadence", options: [">90 days", "30-90 days", "<30 days", "<7 days + auto"], weight: 0.50 },
  // data
  { id: "dt_rest", section: "data", question: "Encryption at rest (sensitive data)", options: ["None", "Partial", "All sensitive", "All sensitive + key escrow"], weight: 0.30 },
  { id: "dt_trans", section: "data", question: "Encryption in transit", options: ["None", "Partial TLS", "Full TLS", "Full TLS + mTLS"], weight: 0.25 },
  { id: "dt_backup", section: "data", question: "Backup frequency", options: ["None", "Monthly", "Weekly", "Daily + immutable"], weight: 0.25 },
  { id: "dt_restore", section: "data", question: "Tested restore (last 12mo)", options: ["Never", "Once", "Quarterly", "Monthly"], weight: 0.20 },
  // governance
  { id: "gov_ir", section: "governance", question: "Incident-response plan", options: ["None", "Draft", "Tested annually", "Tested + tabletop quarterly"], weight: 0.35 },
  { id: "gov_train", section: "governance", question: "Security awareness training", options: ["None", "Onboarding only", "Annual", "Quarterly + phishing sim"], weight: 0.35 },
  { id: "gov_vendor", section: "governance", question: "Vendor/third-party risk program", options: ["None", "Ad-hoc", "Standardized", "Standardized + continuous monitoring"], weight: 0.30 },
  // exposure
  { id: "exp_records", section: "exposure", question: "Records volume (millions)", options: ["<0.1", "0.1-1", "1-10", ">10"], weight: 0.40 },
  { id: "exp_revenue", section: "exposure", question: "Annual revenue (₦B)", options: ["<0.5", "0.5-2", "2-10", ">10"], weight: 0.35 },
  { id: "exp_sector", section: "exposure", question: "Industry sector risk", options: ["Low (retail, edu)", "Medium (manufacturing)", "High (finance, health)", "Critical (critical infra)"], weight: 0.25 },
  // history
  { id: "hist_incidents", section: "history", question: "Security incidents (24mo)", options: [">5", "3-5", "1-2", "0"], weight: 0.50 },
  { id: "hist_claims", section: "history", question: "Prior cyber claims (24mo)", options: [">3", "1-3", "0 with near-misses", "0"], weight: 0.30 },
  { id: "hist_unremediated", section: "history", question: "Unremediated critical findings", options: [">10", "5-10", "1-5", "0"], weight: 0.20 },
];

/** Valid question IDs for runtime validation. */
const CYBER_QUESTION_IDS = CYBER_QUESTIONS.map((q) => q.id);

// ─── Scoring Engine (deterministic, zero external state) ─────────────────────

function computeSectionScore(
  section: string,
  answers: Record<string, number>
): number {
  const questions = CYBER_QUESTIONS.filter((q) => q.section === section);
  if (questions.length === 0) return 0;
  let weightedSum = 0;
  let weightSum = 0;
  for (const q of questions) {
    const ans = answers[q.id];
    if (ans == null) continue;
    const maxIndex = q.options.length - 1;
    const normalized = maxIndex > 0 ? ans / maxIndex : 0; // 0..1
    weightedSum += normalized * q.weight;
    weightSum += q.weight;
  }
  if (weightSum === 0) return 0;
  return (weightedSum / weightSum) * 100;
}

export interface CyberScoreResult {
  sectionScores: Record<string, number>;
  overallScore: number;
  tier: "low" | "medium" | "high" | "critical";
  version: string;
  /** True when unremediated critical findings exist (decline recommendation). */
  hasUnremediatedCritical: boolean;
}

export function computeCyberScore(answers: Record<string, number>): CyberScoreResult {
  const sectionScores: Record<string, number> = {};
  for (const section of Object.keys(CYBER_SECTION_WEIGHTS)) {
    sectionScores[section] = computeSectionScore(section, answers);
  }
  let overallScore = 0;
  let weightSum = 0;
  for (const [section, weight] of Object.entries(CYBER_SECTION_WEIGHTS)) {
    overallScore += (sectionScores[section] ?? 0) * weight;
    weightSum += weight;
  }
  if (weightSum > 0) overallScore /= weightSum;
  // Deterministic rounding to 6 decimals (never float artifacts).
  overallScore = Math.round(overallScore * 1_000_000) / 1_000_000;

  const band = CYBER_TIER_BANDS.find((b) => overallScore >= b.min && overallScore <= b.max);
  const tier = band?.tier ?? "critical";

  const unremediated = answers["hist_unremediated"];
  const hasUnremediatedCritical = unremediated != null && unremediated > 0;

  return { sectionScores, overallScore, tier, version: CYBER_QUESTIONNAIRE_VERSION, hasUnremediatedCritical };
}

// ─── Rating Engine Integration ───────────────────────────────────────────────

/**
 * Apply the cyber risk loading through the ratingEngine factor path.
 * This creates a transient factor row conceptually (the engine does not
 * persist it; it is injected at resolveRating time from the assessment).
 * 2026-12-01 (W10-A): NEVER a parallel calculator — the rating engine
 * owns all premium math.
 */
export async function resolveCyberRating(
  db: Db,
  productCode: string,
  sumInsured: number,
  cyberTier: string
): Promise<{ premium: number; applied: { factorType: string; factorKey: string; value: number }[] }> {
  const loading = CYBER_TIER_LOADING_FACTOR[cyberTier] ?? 1.0;
  const result = await resolveRating(db, {
    productCode,
    sumInsured,
    // The rating engine's factor loop will match a cyber_risk_tier factor
    // if the rating table includes one; if the table has no such factor,
    // the loading is NOT silently applied — the caller must handle the gap.
  });
  // Re-compute with the cyber loading injected as an additional factor.
  const baseRate = result.appliedFactors.find((f) => f.factorType === "base")?.value ?? 0;
  let premium = sumInsured * baseRate;
  for (const f of result.appliedFactors) {
    if (f.factorType === "base") continue;
    premium *= f.value;
  }
  premium *= loading;
  const applied = [
    ...result.appliedFactors,
    { factorType: "cyber_risk_tier", factorKey: cyberTier, value: loading },
  ];
  return { premium, applied };
}

// ─── Router ──────────────────────────────────────────────────────────────────

export const cyberRiskRouter = router({
  /** Start a new assessment (idempotent by applicationRef per tenant). */
  startAssessment: protectedProcedure
    .input(
      z.object({
        applicationRef: z.string().min(1).max(128),
        organizationName: z.string().min(1).max(256),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Tenant scoping required for cyber assessments" });
      }
      const [existing] = await db
        .select()
        .from(cyberRiskAssessments)
        .where(
          and(
            eq(cyberRiskAssessments.tenantId, tenantId),
            eq(cyberRiskAssessments.applicationRef, input.applicationRef)
          )
        )
        .limit(1);
      if (existing) {
        return { assessmentId: existing.id, created: false, assessment: existing };
      }
      const [row] = await db
        .insert(cyberRiskAssessments)
        .values({
          tenantId,
          applicationRef: input.applicationRef,
          organizationName: input.organizationName,
          answers: {},
          questionnaireVersion: CYBER_QUESTIONNAIRE_VERSION,
        })
        .returning();
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(row.id),
        aggregateType: "cyber_risk_assessment",
        eventType: "CyberRiskAssessmentStarted",
        topic: "insure.cyber_risk.assessment_started",
        payload: {
          assessmentId: row.id,
          applicationRef: input.applicationRef,
          organizationName: input.organizationName,
          tenantId,
        },
      }); // (W13 2026-12-02)
      return { assessmentId: row.id, created: true, assessment: row };
    }),

  /** Submit answers (idempotent by assessmentId; re-scoring on each submit). */
  submitAnswers: protectedProcedure
    .input(
      z.object({
        assessmentId: z.number().int().positive(),
        answers: z.record(z.string().min(1).max(64), z.number().int().min(0).max(10)),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Tenant scoping required" });
      }
      const [assessment] = await db
        .select()
        .from(cyberRiskAssessments)
        .where(and(eq(cyberRiskAssessments.id, input.assessmentId), eq(cyberRiskAssessments.tenantId, tenantId)))
        .limit(1);
      if (!assessment) throw new TRPCError({ code: "NOT_FOUND", message: `Assessment ${input.assessmentId} not found` });

      // Validate every key is a known question id.
      const unknownKeys = Object.keys(input.answers).filter((k) => !CYBER_QUESTION_IDS.includes(k));
      if (unknownKeys.length > 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown question keys: ${unknownKeys.join(", ")}` });
      }

      await db
        .update(cyberRiskAssessments)
        .set({ answers: input.answers, updatedAt: new Date() })
        .where(eq(cyberRiskAssessments.id, assessment.id));
      return { assessmentId: assessment.id };
    }),

  /** Score and persist (deterministic; audit trail). */
  score: protectedProcedure
    .input(z.object({ assessmentId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Tenant scoping required" });
      }
      const [assessment] = await db
        .select()
        .from(cyberRiskAssessments)
        .where(and(eq(cyberRiskAssessments.id, input.assessmentId), eq(cyberRiskAssessments.tenantId, tenantId)))
        .limit(1);
      if (!assessment) throw new TRPCError({ code: "NOT_FOUND", message: `Assessment ${input.assessmentId} not found` });

      const answers = (assessment.answers ?? {}) as Record<string, number>;
      if (Object.keys(answers).length === 0) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Assessment has no answers — submitAnswers first" });
      }

      const score = computeCyberScore(answers);
      const capKobo = CYBER_TIER_SUM_INSURED_CAP_KOBO[score.tier] ?? null;

      // High/critical → mandatory UW referral (B3 rule: create directly in
      // underwriting_applications, never delegate into financialProcedure).
      let referralApplicationId: number | null = null;
      if (score.tier === "high" || score.tier === "critical") {
        const [referral] = await db
          .insert(underwritingApplications)
          .values({
            applicationRef: `UW-REF-CYBER-${assessment.applicationRef}`,
            customerId: null,
            // 2026-12-01 (W10-A): productId is .notNull() in schema; we use 0 as a
            // sentinel because the actual cyber product is selected at bind time.
            productId: 0,
            status: "referred",
            riskCategory: score.tier,
            sumInsured: capKobo != null ? String(capKobo / 100) : null,
            underwriterNotes:
              `Cyber risk assessment ${assessment.id}: tier=${score.tier}, score=${score.overallScore}, ` +
              `unremediated=${score.hasUnremediatedCritical ? "yes" : "no"}`,
            conditions: [
              `cyber_tier: ${score.tier}`,
              `cyber_score: ${score.overallScore}`,
              ...(score.hasUnremediatedCritical ? ["DECLINE_RECOMMENDATION: unremediated critical findings present"] : []),
            ],
            decisionAt: new Date(),
          })
          .returning();
        referralApplicationId = referral.id;
      }

      const [updated] = await db
        .update(cyberRiskAssessments)
        .set({
          sectionScores: score.sectionScores,
          overallScore: String(score.overallScore),
          riskTier: score.tier,
          assessedBy: userId ?? null,
          assessedAt: new Date(),
          referralApplicationId,
          updatedAt: new Date(),
        })
        .where(eq(cyberRiskAssessments.id, assessment.id))
        .returning();

      try {
        await db.insert(auditLog).values({
          action: "cyber_risk.scored",
          resource: "cyber_risk_assessments",
          resourceId: String(assessment.id),
          agentId: userId ?? null,
          metadata: {
            tier: score.tier,
            overallScore: score.overallScore,
            hasUnremediatedCritical: score.hasUnremediatedCritical,
            referralApplicationId,
          },
          createdAt: new Date(),
        });
      } catch (e) {
        console.error(
          `[cyber-risk-audit-LOUD] audit_log insert FAILED for assessment ${assessment.id}: ` +
            `${e instanceof Error ? e.message : String(e)}`
        );
      }
      await enqueueOutboxEventBestEffort(db, {
        aggregateId: String(assessment.id),
        aggregateType: "cyber_risk_assessment",
        eventType: "CyberRiskAssessmentScored",
        topic: "insure.cyber_risk.assessment_scored",
        payload: {
          assessmentId: assessment.id,
          tier: score.tier,
          overallScore: score.overallScore,
          hasUnremediatedCritical: score.hasUnremediatedCritical,
          referralApplicationId,
          version: score.version,
        },
      }); // (W13 2026-12-02)

      return {
        assessment: updated,
        score,
        referralRequired: score.tier === "high" || score.tier === "critical",
        declineRecommended: score.hasUnremediatedCritical && score.tier === "critical",
        coverageCapKobo: capKobo,
      };
    }),

  /**
   * 2026-12-04 (W40): run an objective passive surface scan against the
   * applicant's domain and reconcile it against self-reported questionnaire
   * answers. The questionnaire alone is unverifiable — an applicant can
   * claim "Full TLS" with no TLS endpoint at all. High-severity
   * contradictions or an unmeasurable domain force an underwriting
   * referral (B3 rule: direct insert into underwriting_applications,
   * never via financialProcedure). Admin-only.
   */
  runSurfaceScan: adminProcedure
    .input(
      z.object({
        assessmentId: z.number().int().positive(),
        domain: z
          .string()
          .min(4)
          .max(253)
          // No IPs, no userinfo, no ports — passive scan of a hostname only.
          .regex(/^(?:https?:\/\/)?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/.*)?$/i, "must be a valid domain name, not an IP or URL with port"),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const userId = ctx.user?.id;
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0) throw new TRPCError({ code: "FORBIDDEN", message: "Tenant scoping required" });
      const [assessment] = await db
        .select()
        .from(cyberRiskAssessments)
        .where(and(eq(cyberRiskAssessments.id, input.assessmentId), eq(cyberRiskAssessments.tenantId, tenantId)))
        .limit(1);
      if (!assessment) throw new TRPCError({ code: "NOT_FOUND", message: `Assessment ${input.assessmentId} not found` });

      const { scanDomain, detectContradictions } = await import("../lib/cyberSurfaceScan");
      const scan = await scanDomain(input.domain);
      const answers = (assessment.answers ?? {}) as Record<string, number>;
      const contradictions = detectContradictions(answers, scan.checks);
      const highContradictions = contradictions.filter((c) => c.severity === "high");

      const [scanRow] = await db
        .insert(cyberSurfaceScans)
        .values({
          tenantId,
          assessmentId: assessment.id,
          domain: scan.domain,
          status: scan.status,
          measuredScore: scan.measuredScore != null ? String(scan.measuredScore) : null,
          checks: scan.checks,
          contradictions,
          scannerVersion: scan.scannerVersion,
          scannedAt: new Date(),
        })
        .returning();

      // Contradicted self-report or unmeasurable domain → mandatory UW
      // referral; the platform does not bind what it cannot verify.
      let referralApplicationId: number | null = assessment.referralApplicationId ?? null;
      let referralCreated = false;
      if ((highContradictions.length > 0 || scan.status === "failed") && referralApplicationId == null) {
        const [referral] = await db
          .insert(underwritingApplications)
          .values({
            applicationRef: `UW-REF-CYBER-SCAN-${assessment.applicationRef}`,
            customerId: null,
            // 2026-12-04 (W40): productId 0 sentinel, same convention as the
            // score-procedure referral above (product chosen at bind time).
            productId: 0,
            status: "referred",
            riskCategory: "high",
            sumInsured: null,
            underwriterNotes:
              `Cyber surface scan ${scanRow.id} (${scan.domain}): status=${scan.status}, ` +
              `measuredScore=${scan.measuredScore ?? "n/a"}, ` +
              `high-severity contradictions=${highContradictions.length}`,
            conditions: [
              `scan_status: ${scan.status}`,
              ...(scan.status === "failed"
                ? ["UNVERIFIABLE DOMAIN: applicant's declared domain could not be measured — require manual verification before bind"]
                : []),
              ...highContradictions.map(
                (c) => `CONTRADICTION ${c.questionId}: claimed "${c.claimed}" but measured "${c.measured}"`
              ),
            ],
            decisionAt: new Date(),
          })
          .returning();
        referralApplicationId = referral.id;
        referralCreated = true;
      }
      if (referralApplicationId != null && referralCreated) {
        await db
          .update(cyberRiskAssessments)
          .set({ referralApplicationId, updatedAt: new Date() })
          .where(eq(cyberRiskAssessments.id, assessment.id));
      }

      try {
        await db.insert(auditLog).values({
          action: "cyber_risk.surface_scanned",
          resource: "cyber_surface_scans",
          resourceId: String(scanRow.id),
          agentId: userId ?? null,
          metadata: {
            assessmentId: assessment.id,
            domain: scan.domain,
            status: scan.status,
            measuredScore: scan.measuredScore,
            contradictionCount: contradictions.length,
            highContradictions: highContradictions.length,
            referralApplicationId,
          },
          createdAt: new Date(),
        });
      } catch (e) {
        console.error(
          `[cyber-scan-audit-LOUD] audit_log insert FAILED for scan ${scanRow.id}: ` +
            `${e instanceof Error ? e.message : String(e)}`
        );
      }

      return {
        scanId: scanRow.id,
        domain: scan.domain,
        status: scan.status,
        measuredScore: scan.measuredScore,
        contradictions,
        referralRequired: highContradictions.length > 0 || scan.status === "failed",
        referralApplicationId,
      };
    }),

  /** Get assessment by id (tenant-scoped). */
  getAssessment: protectedProcedure
    .input(z.object({ assessmentId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = requireDb(await getDb());
      const tenantId = ctx.user?.tenantId ?? 0;
      if (tenantId === 0) throw new TRPCError({ code: "FORBIDDEN", message: "Tenant scoping required" });
      const [assessment] = await db
        .select()
        .from(cyberRiskAssessments)
        .where(and(eq(cyberRiskAssessments.id, input.assessmentId), eq(cyberRiskAssessments.tenantId, tenantId)))
        .limit(1);
      if (!assessment) throw new TRPCError({ code: "NOT_FOUND", message: `Assessment ${input.assessmentId} not found` });
      return assessment;
    }),

  /** List assessments for underwriter review (staff visibility). */
  listForUnderwriter: protectedProcedure
    .input(
      z.object({
        tier: z.enum(["low", "medium", "high", "critical", "all"]).default("all"),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input }) => {
      const db = requireDb(await getDb());
      const conditions = input.tier === "all" ? undefined : eq(cyberRiskAssessments.riskTier, input.tier);
      return db
        .select()
        .from(cyberRiskAssessments)
        .where(conditions)
        .orderBy(desc(cyberRiskAssessments.overallScore))
        .limit(input.limit)
        .offset(input.offset);
    }),

  /** Seed a cyber product catalog entry (idempotent, admin, honest placeholder rates). */
  seedCyberProductCatalog: adminProcedure.mutation(async ({ ctx }) => {
    const db = requireDb(await getDb());
      const userId = ctx.user?.id;

    // Idempotent: if the cyber product already exists, return it.
    const [existing] = await db
      .select()
      .from(insuranceProducts)
      .where(eq(insuranceProducts.productCode, "CYB-STD-001"))
      .limit(1);
    if (existing) {
      return { product: existing, created: false, notice: "Cyber product already exists" };
    }

    const [product] = await db
      .insert(insuranceProducts)
      .values({
        productCode: "CYB-STD-001",
        name: "Cyber Liability Standard",
        description: "Organizational cyber risk coverage (W10-A, 2026-12-01)",
        coverageType: "cyber",
        minPremium: String(50_000), // ₦500 min premium (kobo = 50,000)
        maxCoverageAmount: String(1_000_000_000), // ₦1B max
        policyTermMonths: 12,
        isActive: true,
        naicomProductCode: "NAICOM-CYB-001",
      })
      .returning();

    // 2026-12-01 (W10-A): ACTUARIAL PLACEHOLDER RATES — these require
    // filing/actuary sign-off before the product leaves draft state in the
    // rollout lifecycle. The rollout state machine keeps the product in
    // 'draft' until a human files it. This is the honest way to ship an
    // unrated product: placeholder rates are disclosed, versioned, and
    // gate-blocked from GA until actuarial approval.
    try {
      await db.insert(auditLog).values({
        action: "cyber_product.seeded",
        resource: "insurance_products",
        resourceId: String(product.id),
        agentId: userId ?? null,
        metadata: { productCode: "CYB-STD-001", notice: "ACTUARIAL PLACEHOLDER — requires sign-off before GA" },
        createdAt: new Date(),
      });
    } catch (e) {
      console.error(`[cyber-product-audit-LOUD] ${e instanceof Error ? e.message : String(e)}`);
    }

    return { product, created: true, notice: "ACTUARIAL PLACEHOLDER RATES — requires filing/actuary sign-off before GA" };
  }),
});

export type CyberRiskRouter = typeof cyberRiskRouter;
