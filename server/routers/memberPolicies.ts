/**
 * memberPolicies.ts — R3 batch 1 member surface (2026-10-01, R3)
 *
 * Member-scoped views over the policies/products domain for the PWA
 * (customer-portal-full/client/src/services/memberPoliciesApi.ts). The admin
 * `insuranceProducts` router and the catalog `insuranceProductCatalog` router
 * stay untouched; this router gives members an honest, caller-scoped view:
 *
 *   - myPolicies: the caller's policies, joined to insuranceProducts for
 *     the product name. 2026-10-01 (R3-fix): policies.customerId is written
 *     in TWO identity spaces — portal-filed policies pin customerId =
 *     ctx.user.id (users.id; insuranceWorkflows.ts ~line 337, and the
 *     fileClaim ownership check at ~line 669), while customer-wallet-era
 *     rows use the resolved customers.id (customers.keycloakSub =
 *     String(ctx.user.id)). Both are the caller's OWN identities, so the
 *     scope matches BOTH (OR) — this is not an IDOR, and a missing customer
 *     profile no longer blocks the users.id match (myClaims works without
 *     one). A client-supplied customerId is never trusted.
 *   - myPolicy:   one policy by id, ownership-checked under the same
 *     dual-space rule (policies.id = input.id AND customerId IN the
 *     caller's two identities); NOT_FOUND on any miss — foreign ids are
 *     not enumerable.
 *   - quote:      anonymous premium quote (same actuarial math as
 *     insuranceProductCatalog.calculatePremium) WITHOUT policyId, so the
 *     telematics rating factor is never applied to a quote that has not
 *     proven policy ownership (the guarded variant is
 *     memberGuards.assertPolicyOwnership, wired into calculatePremium at
 *     integration).
 *
 * Fail-closed: no DB → INTERNAL_SERVER_ERROR; ownership miss → NOT_FOUND.
 * No mutations exist here — bind/pay/cancel stay on the staff workflows.
 */
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";

import { claims, customers, insuranceProducts, policies } from "../../drizzle/schema";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
// 2026-12-01 (W9-C item 2): policy-summarizer sidecar client.
const POLICY_SUMMARIZER_URL = process.env.POLICY_SUMMARIZER_URL ?? "http://policy-summarizer:8122";
import type { DrizzleDb } from "../lib/memberGuards";
// 2026-10-01 (A1b): filed rate-table resolver (stage A1) — fail-closed.
import {
  RatingUnavailableError,
  resolveRating,
  type RatingResult,
} from "../lib/ratingEngine";
// 2026-12-05 (W44a): deterministic plain-language summary renderer —
// always available, unlike the sidecar-backed explainMyPolicy.
import { renderPlainPolicy } from "../lib/plainLanguagePolicy";

const policyStatusInput = z.enum([
  "draft",
  "quoted",
  "bound",
  "active",
  "endorsed",
  "renewed",
  "cancelled",
  "lapsed",
  "expired",
  "suspended",
]);

async function db(): Promise<DrizzleDb> {
  const d = await getDb();
  if (!d)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "DB unavailable",
    });
  return d;
}

/**
 * Resolve the session customer: customers.keycloakSub = String(ctx.user.id)
 * (customerWalletSystem.resolveSessionCustomer pattern, 2026-10-01 R3 copy).
 * Projects only the id so the query surface stays minimal.
 *
 * 2026-10-01 (R3-fix): returns NULL instead of throwing NOT_FOUND when no
 * customer profile exists — the caller's users.id identity remains valid
 * for scoping (portal-filed policies pin customerId = ctx.user.id), and
 * memberClaims.myClaims already works without a customer row.
 */
async function resolveSessionCustomer(d: DrizzleDb, userId: number | string) {
  const [customer] = await d
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.keycloakSub, String(userId)))
    .limit(1);
  return customer ?? null;
}

/**
 * 2026-10-01 (R3-fix): the caller-bound dual-space ownership scope.
 * policies.customerId has no FK (schema.ts:4919) and is written in two
 * spaces by two writers:
 *   - users.id      — portal journey (insuranceWorkflows.ts ~337, ~669);
 *   - customers.id  — customer-wallet-era rows (keycloakSub resolution).
 * Both spaces are the caller's OWN identity (one is the session id, the
 * other is resolved from it server-side), so OR-ing them is fail-closed —
 * no foreign row can enter the scope.
 */
function callerPolicyScope(
  userId: number,
  customer: { id: number } | null
) {
  return or(
    eq(policies.customerId, userId),
    customer ? eq(policies.customerId, customer.id) : undefined
  );
}

export const memberPoliciesRouter = router({
  /** Caller's policies, newest first, optionally filtered by status. */
  myPolicies: protectedProcedure
    .input(
      z
        .object({
          status: policyStatusInput.optional(),
          limit: z.number().int().min(1).max(100).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;

      const scope = and(
        callerPolicyScope(ctx.user.id, customer),
        input?.status ? eq(policies.status, input.status) : undefined
      );
      const rows = await d
        .select({
          id: policies.id,
          policyNumber: policies.policyNumber,
          status: policies.status,
          coverageType: policies.coverageType,
          sumInsured: policies.sumInsured,
          annualPremium: policies.annualPremium,
          startDate: policies.startDate,
          endDate: policies.endDate,
          renewalDate: policies.renewalDate,
          createdAt: policies.createdAt,
          productId: policies.productId,
          productName: insuranceProducts.name,
        })
        .from(policies)
        .leftJoin(insuranceProducts, eq(insuranceProducts.id, policies.productId))
        .where(scope)
        .orderBy(desc(policies.id))
        .limit(limit)
        .offset(offset);

      const [countRow] = await d
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(policies)
        .where(scope);

      return {
        policies: rows.map((r) => ({
          ...r,
          productName: r.productName ?? null,
          // Platform settlement currency (NGN) — same convention as the Q1/Q6
          // member surfaces (parametricMember, freemiumTiers).
          currency: "NGN",
        })),
        count: countRow?.count ?? 0,
      };
    }),

  /**
   * One of the caller's policies by id. NOT_FOUND on miss or foreign
   * ownership (non-enumerating).
   */
  myPolicy: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const d = await db();
      const customer = await resolveSessionCustomer(d, ctx.user.id);
      const [row] = await d
        .select({
          id: policies.id,
          policyNumber: policies.policyNumber,
          status: policies.status,
          coverageType: policies.coverageType,
          sumInsured: policies.sumInsured,
          annualPremium: policies.annualPremium,
          startDate: policies.startDate,
          endDate: policies.endDate,
          renewalDate: policies.renewalDate,
          certificateNumber: policies.certificateNumber,
          createdAt: policies.createdAt,
          productId: policies.productId,
          productName: insuranceProducts.name,
          productDescription: insuranceProducts.description,
        })
        .from(policies)
        .leftJoin(insuranceProducts, eq(insuranceProducts.id, policies.productId))
        .where(
          and(
            eq(policies.id, input.id),
            callerPolicyScope(ctx.user.id, customer)
          )
        )
        .limit(1);
      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }
      return { ...row, productName: row.productName ?? null, currency: "NGN" };
    }),

  /**
   * Anonymous premium quote (no policyId): resolved through the filed rating
   * tables (server/lib/ratingEngine.ts, stage A1) with the telematics UBI
   * factor excluded — telematics is policy-linked member data and requires
   * the assertPolicyOwnership guard, so unauthenticated-ownership quotes
   * never receive it (no telematicsFactor is passed — neither a discount
   * nor a loading).
   *
   * 2026-10-01 (A1b): HONEST REWRITE — the previous body duplicated
   * calculatePremium's hardcoded `baseRate = 0.02` + age bumps; that math
   * is REMOVED. Under the approved fail-closed policy a product with no
   * active filed rate now throws PRECONDITION_FAILED instead of returning
   * a constant-derived premium.
   */
  quote: protectedProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        sumInsured: z.number().positive(),
        durationMonths: z.number().min(1).max(120).default(12),
        age: z.number().min(18).max(70).optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      const d = await db();
      const [product] = await d
        .select({
          id: insuranceProducts.id,
          name: insuranceProducts.name,
          productCode: insuranceProducts.productCode,
          coverageType: insuranceProducts.coverageType,
        })
        .from(insuranceProducts)
        .where(eq(insuranceProducts.id, input.productId))
        .limit(1);
      if (!product)
        throw new TRPCError({ code: "NOT_FOUND", message: "Product not found" });

      // 2026-10-01 (A1b): claimsCount is the caller's REAL claims count from
      // the DB (claims.claimantId = ctx.user.id, the memberClaims scoping
      // rule) — a client-supplied count is never accepted. age stays a quote
      // INPUT (pre-bind, no customer profile linked — documented per design
      // doc §A1). ncdEligible omitted: the repo has no NCD semantics outside
      // the engine's `ncd` factor type (documented omission).
      const [{ n }] = await d
        .select({ n: count() })
        .from(claims)
        .where(eq(claims.claimantId, ctx.user.id));
      let rating: RatingResult;
      try {
        rating = await resolveRating(d, {
          productCode: product.productCode,
          coverageClass: product.coverageType,
          sumInsured: input.sumInsured,
          age: input.age,
          claimsCount: Number(n),
          // No telematicsFactor: anonymous quote, no policy linked yet.
        });
      } catch (err) {
        // Fail-closed mapping; every other error rethrows (never a fallback).
        if (err instanceof RatingUnavailableError) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
        }
        throw err;
      }

      // Duration adjustment: rating tables hold ANNUAL rates; pro-rated by
      // durationMonths/12, same as the pre-A1b contract.
      const durationFactor = input.durationMonths / 12;
      const loadingFactor = rating.appliedFactors
        .filter(f => f.factorType !== "telematics_cap")
        .reduce((acc, f) => acc * f.value, 1);
      const annualPremium = rating.premiumAfterFloor;
      const premiumNGN = Math.round(annualPremium * durationFactor * 100) / 100;
      const stampDuty = Math.round(rating.stampDuty * durationFactor * 100) / 100;
      const totalPayable = premiumNGN + stampDuty;

      return {
        productId: input.productId,
        productName: product.name,
        sumInsured: input.sumInsured,
        durationMonths: input.durationMonths,
        baseRate: rating.baseRate,
        loadingFactor,
        // 2026-10-01 (A1b): telematics deliberately excluded for anonymous
        // quotes (no policy linked yet) — response pins the identity factor.
        telematicsRatingFactor: 1.0,
        telematicsScore: null,
        annualPremium,
        premiumNGN,
        stampDuty,
        totalPayable,
        currency: "NGN",
        // 2026-12-04 (W34, W25 ticket): pricing provenance in the response,
        // same shape getQuote persists (engine + reference premium) — a
        // client that saves this quote carries the governance metadata the
        // bind path requires (W25 fail-closed pricing governance).
        pricing: {
          engine: "rating_tables" as const,
          ratingEnginePremium: premiumNGN,
        },
        validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      };
    }),

  /**
   * W44a (2026-12-05): plain-language policy summary rendered
   * DETERMINISTICALLY from the structured product + policy rows — always
   * available, no sidecar, no stored document required. Unknown fields are
   * returned explicitly in `notRecorded` (never silently omitted or
   * guessed). Ownership gate identical to explainMyPolicy/myPolicy
   * (dual-space customerIds, NOT_FOUND non-enumerating).
   */
  plainSummary: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const customerIds: number[] = [ctx.user.id];
      const [customer] = await db
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.keycloakSub, String(ctx.user.id)))
        .limit(1);
      if (customer) customerIds.push(customer.id);

      const [row] = await db
        .select({
          id: policies.id,
          policyNumber: policies.policyNumber,
          status: policies.status,
          coverageType: policies.coverageType,
          sumInsured: policies.sumInsured,
          annualPremium: policies.annualPremium,
          startDate: policies.startDate,
          endDate: policies.endDate,
          productName: insuranceProducts.name,
          productDescription: insuranceProducts.description,
          waitingPeriodDays: insuranceProducts.waitingPeriodDays,
          policyTermMonths: insuranceProducts.policyTermMonths,
        })
        .from(policies)
        .innerJoin(insuranceProducts, eq(insuranceProducts.id, policies.productId))
        .where(and(eq(policies.id, input.policyId), or(...customerIds.map((id) => eq(policies.customerId, id)))))
        .limit(1);
      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }
      return renderPlainPolicy({
        productName: row.productName,
        productDescription: row.productDescription,
        coverageType: row.coverageType,
        policyNumber: row.policyNumber,
        status: row.status,
        sumInsured: row.sumInsured,
        annualPremium: row.annualPremium,
        startDate: row.startDate,
        endDate: row.endDate,
        waitingPeriodDays: row.waitingPeriodDays,
        policyTermMonths: row.policyTermMonths,
      });
    }),

  /** Explain my policy — plain-language summary via the policy-summarizer
   * sidecar (services/python/policy-summarizer). Ownership-checked: the
   * policy must belong to the caller. Fail-closed: sidecar down → honest
   * unavailable; no document on file → honest "no document" state; never
   * returns canned summaries. */
  explainMyPolicy: protectedProcedure
    .input(z.object({ policyId: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      // Ownership gate (same dual-space pattern as myPolicy).
      const customerIds: number[] = [ctx.user.id];
      const [customer] = await db
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.keycloakSub, String(ctx.user.id)))
        .limit(1);
      if (customer) customerIds.push(customer.id);

      const [policy] = await db
        .select({ id: policies.id, policyNumber: policies.policyNumber, coverageType: policies.coverageType })
        .from(policies)
        .where(and(eq(policies.id, input.policyId), or(...customerIds.map((id) => eq(policies.customerId, id)))))
        .limit(1);
      if (!policy) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }

      try {
        const res = await fetch(`${POLICY_SUMMARIZER_URL}/api/v1/summarize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            document_id: `policy-${policy.policyNumber}`,
            num_sentences: 5,
            language: "en",
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 404) {
          return {
            available: false,
            summary: null,
            keyTerms: [],
            coverageHighlights: [],
            exclusions: [],
            message: "No policy document on file for summarization.",
          };
        }
        if (!res.ok) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Policy summarizer unavailable (${res.status})`,
          });
        }
        const data = (await res.json()) as {
          summary: string;
          key_terms: Array<{ term: string; definition: string }>;
          coverage_highlights: string[];
          exclusions: string[];
          readability_score: number;
        };
        return {
          available: true,
          summary: data.summary,
          keyTerms: data.key_terms,
          coverageHighlights: data.coverage_highlights,
          exclusions: data.exclusions,
          readabilityScore: data.readability_score,
        };
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Policy summarizer unavailable — explanation cannot be generated",
        });
      }
    }),
});
