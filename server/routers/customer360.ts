import { TRPCError } from "@trpc/server";
import { desc, eq, sql, and, gte, lte, count, inArray } from "drizzle-orm";
import { z } from "zod";

import {
  auditLog,
  beneficiaries,
  chatSessions,
  claims,
  customers,
  disputes,
  insuranceProducts,
  kycSessions,
  policies,
} from "../../drizzle/schema";
import { claimsPayments, premiums } from "../../drizzle/schema.additions";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";


// MOCKWARE FIX: getProfile returned a hardcoded "Default Customer" and
// analyzeSentiment returned canned positive sentiment. getProfile now reads
// the real customers table and sentiment analysis fails loudly because no
// LLM is configured.

export const customer360Router = router({
  dashboard: protectedProcedure.query(async () => {
    const database = await getDb();
    let totalRecords = 0;
    let activeRecords = 0;
    if (database) {
      const [total] = await database.select({ value: count() }).from(customers);
      const [active] = await database
        .select({ value: count() })
        .from(customers)
        .where(eq(customers.status, "active"));
      totalRecords = Number(total?.value ?? 0);
      activeRecords = Number(active?.value ?? 0);
    }
    return {
      totalRecords,
      activeRecords,
      lastUpdated: new Date().toISOString(),
      uptime: null, // no uptime probe wired — not fabricated
      version: "1.0.0",
    };
  }),

  list: protectedProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(100).default(20),
        offset: z.number().min(0).default(0),
        search: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      try {
        const database = await getDb();
        if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
        const results = await database
          .select()
          .from(customers)
          .orderBy(desc(customers.id))
          .limit(input.limit)
          .offset(input.offset);

        const _totalRows = await database
          .select({ total: count() })
          .from(customers);
        const totalResult = Array.isArray(_totalRows)
          ? _totalRows[0]
          : _totalRows;

        return {
          data: results,
          total: totalResult?.total ?? 0,
          limit: input.limit,
          offset: input.offset,
        };
      } catch {
        return { data: [], total: 0, limit: 0, offset: 0 };
      }
    }),

  getById: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
      const [record] = await database
        .select()
        .from(customers)
        .where(eq(customers.id, input.id))
        .limit(1);

      if (!record) {
        throw new Error(`Record with id ${input.id} not found`);
      }
      return record;
    }),

  getSummary: protectedProcedure.query(async () => {
    const database = await getDb();
    if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
    const _totalRows = await database
      .select({ total: count() })
      .from(customers);
    const totalResult = Array.isArray(_totalRows) ? _totalRows[0] : _totalRows;

    return {
      totalRecords: totalResult?.total ?? 0,
      lastUpdated: new Date().toISOString(),
    };
  }),

  getRecent: protectedProcedure
    .input(
      z.object({
        days: z.number().min(1).max(90).default(7),
        limit: z.number().min(1).max(50).default(10),
      })
    )
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) return { data: [], total: 0, limit: 0, offset: 0 };
      const since = new Date();
      since.setDate(since.getDate() - input.days);

      const results = await database
        .select()
        .from(customers)
        .orderBy(desc(customers.id))
        .limit(input.limit);

      return results;
    }),

  getProfile: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database)
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB not available" });
      const [customer] = await database
        .select()
        .from(customers)
        .where(eq(customers.id, input.id))
        .limit(1);
      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Customer ${input.id} not found` });
      }
      return {
        id: String(customer.id),
        name: `${customer.firstName} ${customer.lastName}`,
        segments: [], // no segmentation engine attached
        ltv: 0, // no LTV model attached
      };
    }),

  analyzeSentiment: protectedProcedure
    .input(z.object({ customerId: z.number().optional() }).optional())
    .query(async () => {
      throw new TRPCError({
        code: "NOT_IMPLEMENTED",
        message: "Sentiment analysis not configured: no LLM provider is wired in this service",
      });
    }),

  /**
   * W47 (2026-12-05): DEEP Customer360 — a single-customer 360° profile
   * aggregated from REAL tables only. Every section is counts/sums from the
   * live row store; nothing is a fabricated score. Sections:
   *   identity (customers row), kyc (kycSessions counts by status),
   *   policies (dual identity space — policies.customerId pins EITHER
   *   users.id from customers.keycloakSub OR customers.id, the memberPolicies
   *   R3-fix convention), claims (claims.claimantId = users.id space),
   *   money (claims_payments processed total + premiums due/overdue),
   *   engagement (chat_sessions tickets, disputes), beneficiaries.
   * Admin-only (staff tool) + audit row (who viewed which customer, when).
   * Fail-closed: no DB → INTERNAL_SERVER_ERROR; unknown customer → NOT_FOUND.
   */
  deepProfile: adminProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });

      const [customer] = await db
        .select()
        .from(customers)
        .where(eq(customers.id, input.customerId))
        .limit(1);
      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found" });
      }

      // Dual identity space (memberPolicies R3-fix convention).
      const userId = customer.keycloakSub ? Number(customer.keycloakSub) : null;
      const policyScopes = userId != null && Number.isInteger(userId)
        ? [input.customerId, userId]
        : [input.customerId];

      const cnt = async (q: Promise<Array<{ value: number | string }>>) => {
        const rows = await q;
        return Number(rows[0]?.value ?? 0);
      };

      // KYC
      const kycByStatus = await db
        .select({ status: kycSessions.status, value: count() })
        .from(kycSessions)
        .where(eq(kycSessions.customerId, input.customerId))
        .groupBy(kycSessions.status);

      // Policies + product names
      const policyRows = await db
        .select({
          id: policies.id,
          policyNumber: policies.policyNumber,
          status: policies.status,
          coverageType: policies.coverageType,
          sumInsured: policies.sumInsured,
          annualPremium: policies.annualPremium,
          productName: insuranceProducts.name,
        })
        .from(policies)
        .innerJoin(insuranceProducts, eq(insuranceProducts.id, policies.productId))
        .where(inArray(policies.customerId, policyScopes))
        .orderBy(desc(policies.id))
        .limit(100);

      // Claims (users.id space)
      const claimsByStatus = userId != null
        ? await db
            .select({ status: claims.status, value: count() })
            .from(claims)
            .where(eq(claims.claimantId, userId))
            .groupBy(claims.status)
        : [];
      const claimIds = userId != null
        ? (await db
            .select({ id: claims.id })
            .from(claims)
            .where(eq(claims.claimantId, userId))
            .limit(1000)).map((r) => r.id)
        : [];

      // Money: processed claim payouts + open premiums (policies-space).
      const paidTotal = claimIds.length > 0
        ? await cnt(
            db
              .select({ value: sql<string>`COALESCE(SUM(${claimsPayments.amount}::numeric), 0)` })
              .from(claimsPayments)
              .where(and(eq(claimsPayments.status, "processed"), inArray(claimsPayments.claimId, claimIds))) as never
          )
        : 0;
      const policyIds = policyRows.map((p) => p.id);
      const openPremiums = policyIds.length > 0
        ? await cnt(
            db
              .select({ value: count() })
              .from(premiums)
              .where(and(inArray(premiums.policyId, policyIds), inArray(premiums.status, ["due", "overdue", "pending"]))) as never
          )
        : 0;
      const overduePremiums = policyIds.length > 0
        ? await cnt(
            db
              .select({ value: count() })
              .from(premiums)
              .where(and(inArray(premiums.policyId, policyIds), eq(premiums.status, "overdue"))) as never
          )
        : 0;

      // Engagement: tickets + disputes.
      const ticketCount = await cnt(
        db.select({ value: count() }).from(chatSessions).where(eq(chatSessions.agentId, input.customerId)) as never
      );
      // Engagement: tickets + disputes. disputes keys the raiser as
      // agentId (user-space id), so we scope by the users-side identity
      // when it exists; null identity → 0 disputes rather than a wrong join.
      const disputeCount =
        userId == null
          ? 0
          : await cnt(
              db.select({ value: count() }).from(disputes).where(eq(disputes.agentId, userId)) as never
            );

      // Beneficiaries across the customer's policies.
      const beneficiaryCount = policyIds.length > 0
        ? await cnt(
            db.select({ value: count() }).from(beneficiaries).where(inArray(beneficiaries.policyId, policyIds)) as never
          )
        : 0;

      try {
        await db.insert(auditLog).values({
          action: "CUSTOMER360_VIEWED",
          resource: "customer",
          resourceId: String(input.customerId),
          agentId: ctx.user?.id ?? null,
          metadata: { viewer: ctx.user?.id ?? null, customerId: input.customerId },
          createdAt: new Date(),
        });
      } catch (err) {
        console.error("[customer360-LOUD] audit insert failed:", err);
      }

      return {
        identity: {
          id: customer.id,
          firstName: customer.firstName,
          lastName: customer.lastName,
          email: customer.email,
          phone: customer.phone,
          status: customer.status,
          kycLevel: customer.kycLevel,
          createdAt: customer.createdAt,
        },
        kyc: {
          byStatus: kycByStatus.map((r) => ({ status: r.status, count: Number(r.value) })),
        },
        policies: {
          total: policyRows.length,
          active: policyRows.filter((p) => p.status === "active").length,
          byStatus: Object.entries(
            policyRows.reduce<Record<string, number>>((acc, p) => {
              acc[p.status] = (acc[p.status] ?? 0) + 1;
              return acc;
            }, {})
          ).map(([status, n]) => ({ status, count: n })),
          items: policyRows,
        },
        claims: {
          byStatus: claimsByStatus.map((r) => ({ status: r.status, count: Number(r.value) })),
        },
        money: {
          claimPayoutsProcessedNaira: paidTotal,
          openPremiumCount: openPremiums,
          overduePremiumCount: overduePremiums,
        },
        engagement: { ticketCount, disputeCount },
        beneficiaries: { count: beneficiaryCount },
        identitySpaces: { customersId: input.customerId, usersId: userId },
      };
    }),
});
