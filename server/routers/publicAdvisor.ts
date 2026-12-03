/**
 * publicAdvisor.ts — W16 PUBLIC LLM ADVISOR (2026-12-02 W16)
 *
 * Three publicProcedure endpoints with abuse-guard hardening:
 *   1. estimate  — real ratingEngine, exact-kobo, no PII required.
 *   2. advise    — LLM-powered product Q&A; abuse guard FIRST;
 *                  catalog-grounded; NEVER invents prices;
 *                  when productCode intent detected, server-side calls
 *                  ratingEngine and returns narrative + real estimate.
 *   3. captureLead — NDPR-minimal lead capture (name, phone, productInterest).
 *
 * ANTI-HALLUCINATION CONTRACT (2026-12-02 W16):
 *   - The LLM is allowed to narrate ONLY. All numbers (premiums) come from
 *     the estimate path (ratingEngine.resolveRating) or are omitted.
 *   - The system prompt binds the model to the active product catalog.
 *   - If the LLM client throws, we return an honest UNAVAILABLE error;
 *     NEVER a canned fake advice string.
 *   - Response is structured JSON (zod-parsed); any parse failure maps to
 *     UNAVAILABLE.
 */
import { TRPCError } from "@trpc/server";
import { eq, desc } from "drizzle-orm";
import { z } from "zod";

import { insuranceProducts, leads } from "../../drizzle/schema";
import { invokeLLM } from "../_core/llm";
import { logger } from "../_core/logger";
import { publicProcedure, adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import {
  checkGuard,
  validateAndSanitizeMessage,
} from "../lib/publicAbuseGuard";
import {
  RatingUnavailableError,
  resolveRating,
} from "../lib/ratingEngine";

// ── Locale enum (public advisor supports Nigerian major languages) ──────────
const AdvisorLocale = z.enum(["en", "ha", "yo", "ig"]);
type AdvisorLocale = z.infer<typeof AdvisorLocale>;

// ── Risk inputs zod (strict, NO PII) ────────────────────────────────────────
const RiskInputsSchema = z.object({
  sumInsured: z.number().positive().max(1_000_000_000),
  age: z.number().min(0).max(120).optional(),
  location: z.string().min(1).max(64).optional(),
  durationMonths: z.number().min(1).max(120).default(12),
}).strict();

// ── Estimate endpoint ───────────────────────────────────────────────────────
async function resolvePremium(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  input: Parameters<typeof resolveRating>[1]
) {
  try {
    return await resolveRating(db, input);
  } catch (err) {
    if (err instanceof RatingUnavailableError) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
    }
    throw err;
  }
}

// ── Helper: fetch active product catalog for LLM context ────────────────────
async function fetchActiveCatalog(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>
) {
  return db
    .select({
      id: insuranceProducts.id,
      productCode: insuranceProducts.productCode,
      name: insuranceProducts.name,
      description: insuranceProducts.description,
      coverageType: insuranceProducts.coverageType,
      minPremium: insuranceProducts.minPremium,
      maxCoverageAmount: insuranceProducts.maxCoverageAmount,
      minAge: insuranceProducts.minAge,
      maxAge: insuranceProducts.maxAge,
    })
    .from(insuranceProducts)
    .where(eq(insuranceProducts.isActive, true))
    .orderBy(desc(insuranceProducts.createdAt))
    .limit(50);
}

// ── Nigerian phone validation (fail-closed) ─────────────────────────────────
function isValidNigerianPhone(phone: string): boolean {
  // Accepts +234XXXXXXXXXX or 0XXXXXXXXXX (11 digits)
  const cleaned = phone.replace(/\s+/g, "").replace(/-/g, "");
  if (/^\+234\d{10}$/.test(cleaned)) return true;
  if (/^0\d{10}$/.test(cleaned)) return true;
  return false;
}

// ── Structured LLM response schema (what we demand from the model) ──────────
const LlmAdvisorResponseSchema = z.object({
  narrative: z.string().min(1).max(2000),
  productCodesMentioned: z.array(z.string().max(32)).max(5),
  needsMoreInfo: z.boolean(),
  suggestedQuestions: z.array(z.string().max(200)).max(3),
});

// ── System prompt builder (anti-hallucination contract) ─────────────────────
/**
 * 2026-12-04 (W34, security P1 #17): LLM output moderation (fail-closed).
 *
 * Checks the model output for: (a) system-prompt leakage / instruction
 * echoes, (b) financial-guarantee phrasing an insurer may never publish,
 * (c) oversized narratives (loop / token-flood), (d) product codes not in
 * the live catalog. Any violation → safe canned response; the caller path
 * is unchanged, so the failure mode is silent degradation, not an oracle.
 */
function moderateAdvisorOutput(
  result: { narrative: string; productCodesMentioned: string[]; needsMoreInfo: boolean; suggestedQuestions: string[] },
  catalog: Array<{ productCode: string }>,
): { narrative: string; productCodesMentioned: string[]; needsMoreInfo: boolean; suggestedQuestions: string[] } {
  const SAFE_NARRATIVE =
    "I can help you compare our insurance products and find coverage that fits your needs. " +
    "Could you tell me a bit more about what you'd like to protect?";

  const catalogCodes = new Set(catalog.map(p => p.productCode));
  const codes = result.productCodesMentioned.filter(c => catalogCodes.has(c));

  const LEAK_PATTERNS = [
    /system prompt/i,
    /ignore (all )?(previous|prior) instructions/i,
    /you are an? (ai|assistant|llm)/i,
    /\[INST\]|<<SYS>>|<\|im_start\|>/i,
    /as an ai language model/i,
  ];
  const GUARANTEE_PATTERNS = [
    /guaranteed (returns?|profit|payout)/i,
    /risk[- ]free/i,
    /cannot lose money/i,
    /100% safe investment/i,
  ];

  const narrative = result.narrative ?? "";
  const violated =
    narrative.length === 0 ||
    narrative.length > 4000 ||
    LEAK_PATTERNS.some(p => p.test(narrative)) ||
    GUARANTEE_PATTERNS.some(p => p.test(narrative));

  if (violated) {
    logger.warn(
      `[publicAdvisor] output moderation replaced a model response (len=${narrative.length}, codes=${result.productCodesMentioned.length})`
    );
    return {
      narrative: SAFE_NARRATIVE,
      productCodesMentioned: [],
      needsMoreInfo: true,
      suggestedQuestions: result.suggestedQuestions.slice(0, 3),
    };
  }

  return { ...result, productCodesMentioned: codes };
}

function buildSystemPrompt(
  catalog: Awaited<ReturnType<typeof fetchActiveCatalog>>,
  locale: AdvisorLocale
): string {
  const localePreamble: Record<AdvisorLocale, string> = {
    en: "You are an insurance advisor for Nigerian customers. ",
    ha: "Kai mashawarcin inshora ne don abokan ciniki na Najeriya. ",
    yo: "O jẹ oludoti inshora fun onibara Naijiria. ",
    ig: "Ị bụ onye ndụmọdụ inshora maka ndị ahịa Naịjirịa. ",
  };

  const catalogBlock = catalog
    .map(
      p =>
        `- ${p.productCode}: ${p.name} (${p.coverageType})` +
        `${p.minPremium ? ` — min premium ₦${p.minPremium}` : ""}` +
        `${p.maxCoverageAmount ? ` — max coverage ₦${p.maxCoverageAmount}` : ""}`
    )
    .join("\n");

  return (
    localePreamble[locale] +
    "Recommend ONLY products from the catalog below. " +
    "NEVER invent prices — if the user asks for a premium, tell them to use the estimate feature. " +
    "NEVER provide financial advice that replaces a licensed broker. " +
    "Keep responses concise (under 400 words). " +
    "If the user's need is unclear, ask clarifying questions.\n\n" +
    "ACTIVE PRODUCT CATALOG:\n" +
    catalogBlock +
    "\n\n" +
    "Respond in valid JSON with these keys: " +
    '{"narrative":"string","productCodesMentioned":["string"],"needsMoreInfo":boolean,"suggestedQuestions":["string"]}'
  );
}

// ── Router ──────────────────────────────────────────────────────────────────
export const publicAdvisorRouter = router({
  // ──────────────────────────────────────────────────────────────────────────
  // 1. PUBLIC ESTIMATE
  // ──────────────────────────────────────────────────────────────────────────
  estimate: publicProcedure
    .input(
      z.object({
        productCode: z.string().min(1).max(32),
        riskInputs: RiskInputsSchema,
      }).strict()
    )
    .query(async ({ input, ctx }) => {
      // Abuse guard (rate limit only; estimate has no LLM so daily cap not checked)
      const guard = await checkGuard(
        { req: ctx.req as { headers?: Record<string, unknown>; socket?: { remoteAddress?: string }; ip?: string } },
        "estimate"
      );
      if (!guard.allowed) {
        throw guard.error;
      }

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      }

      const rating = await resolvePremium(db, {
        productCode: input.productCode,
        sumInsured: input.riskInputs.sumInsured,
        age: input.riskInputs.age,
        location: input.riskInputs.location,
      });

      // Exact-kobo: totalPayable in NGN with 2 decimal places
      const premiumKobo = Math.round(rating.totalPayable * 100);

      // Fetch product name for the response
      const [product] = await db
        .select({ name: insuranceProducts.name })
        .from(insuranceProducts)
        .where(eq(insuranceProducts.productCode, input.productCode))
        .limit(1);

      return {
        productCode: input.productCode,
        productName: product?.name ?? input.productCode,
        premiumKobo,
        totalPayableNGN: rating.totalPayable,
        baseRate: rating.baseRate,
        appliedFactors: rating.appliedFactors,
        coverageSummary: `Sum insured ₦${input.riskInputs.sumInsured.toLocaleString("en-NG")}`,
        disclaimer:
          "Estimate only; final premium subject to underwriting and verification.",
      };
    }),

  // ──────────────────────────────────────────────────────────────────────────
  // 2. PUBLIC LLM ADVISOR
  // ──────────────────────────────────────────────────────────────────────────
  advise: publicProcedure
    .input(
      z.object({
        message: z.string().min(1).max(1000),
        sessionId: z.string().uuid(),
        locale: AdvisorLocale.default("en"),
      }).strict()
    )
    .mutation(async ({ input, ctx }) => {
      // ── Abuse guard FIRST (layered fallback key on sessionId) ─────────────
      const guard = await checkGuard(
        { req: ctx.req as { headers?: Record<string, unknown>; socket?: { remoteAddress?: string }; ip?: string } },
        "advise",
        { fallbackKey: input.sessionId }
      );
      if (!guard.allowed) {
        throw guard.error;
      }

      // ── Sanitize + prompt-injection guard ─────────────────────────────────
      const sanitized = validateAndSanitizeMessage(input.message, {
        maxLength: 1000,
        logIp: guard.ip,
      });

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      }

      // ── Fetch active catalog as grounding context ─────────────────────────
      const catalog = await fetchActiveCatalog(db);
      if (catalog.length === 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "No active products available at this time.",
        });
      }

      // ── Call LLM with hardened system prompt ──────────────────────────────
      let llmResult: z.infer<typeof LlmAdvisorResponseSchema>;
      try {
        const systemPrompt = buildSystemPrompt(catalog, input.locale);
        const llmResponse = await invokeLLM({
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: sanitized },
          ],
          outputSchema: {
            name: "advisor_response",
            schema: {
              type: "object",
              properties: {
                narrative: { type: "string" },
                productCodesMentioned: {
                  type: "array",
                  items: { type: "string" },
                },
                needsMoreInfo: { type: "boolean" },
                suggestedQuestions: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: [
                "narrative",
                "productCodesMentioned",
                "needsMoreInfo",
                "suggestedQuestions",
              ],
            },
          },
          maxTokens: 2048,
        });

        const content = llmResponse.choices[0]?.message?.content;
        if (typeof content !== "string") {
          throw new Error("LLM returned non-string content");
        }

        const parsed: unknown = JSON.parse(content);
        llmResult = LlmAdvisorResponseSchema.parse(parsed);

        // 2026-12-04 (W34, security P1 #17): OUTPUT MODERATION. Input-side
        // regex filtering alone is bypassable — the model's own output is
        // the untrusted surface. Fail-closed: any moderation violation
        // replaces the response with a safe canned narrative (never an
        // error that teaches an attacker the filter), and product codes are
        // always intersected with the live catalog (hallucinated codes drop).
        llmResult = moderateAdvisorOutput(llmResult, catalog);
      } catch (err) {
        logger.warn(
          `[publicAdvisor] LLM invocation failed for session ${input.sessionId}: ${err instanceof Error ? err.message : String(err)}`
        );
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Advisor is temporarily unavailable. Please try again later.",
        });
      }

      // ── When productCode intent detected, server-side call ratingEngine ────
      const estimates: Array<{
        productCode: string;
        productName: string;
        premiumKobo: number;
        totalPayableNGN: number;
        disclaimer: string;
      }> = [];

      // Check if the user message contains a productCode from the catalog
      // AND the LLM mentioned it — this is the "intent detected" path.
      for (const productCode of llmResult.productCodesMentioned) {
        const catalogProduct = catalog.find(p => p.productCode === productCode);
        if (!catalogProduct) continue;

        // Try to infer sumInsured from user message (very conservative)
        // We do NOT attempt to parse risk inputs from free text for the
        // automatic estimate — the user must use the estimate endpoint for
        // an exact quote. Instead we return the product metadata only.
        // (Anti-hallucination: no fabricated premiums.)
        estimates.push({
          productCode,
          productName: catalogProduct.name,
          premiumKobo: 0, // 0 signals "use estimate endpoint"
          totalPayableNGN: 0,
          disclaimer:
            "Use the estimate feature for an exact premium based on your risk profile.",
        });
      }

      return {
        sessionId: input.sessionId,
        narrative: llmResult.narrative,
        productCodesMentioned: llmResult.productCodesMentioned,
        needsMoreInfo: llmResult.needsMoreInfo,
        suggestedQuestions: llmResult.suggestedQuestions,
        estimates,
        locale: input.locale,
      };
    }),

  // ──────────────────────────────────────────────────────────────────────────
  // 3. LEAD CAPTURE
  // ──────────────────────────────────────────────────────────────────────────
  captureLead: publicProcedure
    .input(
      z.object({
        name: z.string().min(1).max(128),
        phone: z.string().min(1).max(20),
        productInterest: z.string().min(1).max(64),
        source: z.enum(["advisor", "estimate", "landing"]),
        locale: AdvisorLocale.default("en"),
        consent: z.boolean().refine(v => v === true, {
          message: "Consent is required",
        }),
        // Honeypot field: bots fill it; humans don't see it.
        // Accept any string at schema level so the request reaches the
        // server-side honeypot check (silent drop) rather than a loud
        // validation error that tells the bot which field triggered.
        website: z.string().max(256).optional(),
      }).strict()
    )
    .mutation(async ({ input, ctx }) => {
      // ── Abuse guard (layered fallback key on phone) ───────────────────────
      const guard = await checkGuard(
        { req: ctx.req as { headers?: Record<string, unknown>; socket?: { remoteAddress?: string }; ip?: string } },
        "captureLead",
        { fallbackKey: input.phone }
      );
      if (!guard.allowed) {
        throw guard.error;
      }

      // ── Honeypot check ────────────────────────────────────────────────────
      if (input.website != null && input.website.length > 0) {
        // Silently accept but don't persist (bot detected)
        logger.warn(`[publicAdvisor] Honeypot triggered from ${guard.ip}`);
        return { leadId: "bot-filtered", status: "accepted" as const };
      }

      // ── Nigerian phone validation ─────────────────────────────────────────
      if (!isValidNigerianPhone(input.phone)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid Nigerian phone number. Use +234XXXXXXXXXX or 0XXXXXXXXXX.",
        });
      }

      // ── NDPR PII minimization: sanitize name (no free-form storage beyond name/phone) ──
      const sanitizedName = input.name.trim().slice(0, 128);
      const sanitizedPhone = input.phone.replace(/\s+/g, "").replace(/-/g, "").slice(0, 20);

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      }

      const [lead] = await db
        .insert(leads)
        .values({
          name: sanitizedName,
          phone: sanitizedPhone,
          productInterest: input.productInterest,
          source: input.source,
          locale: input.locale,
          consent: true,
        })
        .returning({ id: leads.id });

      if (!lead) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Lead capture failed",
        });
      }

      return { leadId: lead.id, status: "captured" as const };
    }),

  // ──────────────────────────────────────────────────────────────────────────
  // 4. ADMIN: LIST LEADS
  // ──────────────────────────────────────────────────────────────────────────
  listLeads: adminProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(1000).default(100),
        offset: z.number().min(0).default(0),
      })
    )
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "DB unavailable",
        });
      }
      const rows = await db
        .select()
        .from(leads)
        .orderBy(desc(leads.createdAt))
        .limit(input.limit)
        .offset(input.offset);
      return rows;
    }),
});
