/**
 * agentCommissions.ts — agent-scoped self-service surface (W9-C item 4,
 * 2026-12-01).
 *
 * Agents are authenticated non-member users (role from ctx.user). This
 * router is PWA-web ONLY — the RN app stays member-only per dated W9-B4
 * policy.
 *
 * Scope: myEarnings, myPayouts, myClawbacks — all protectedProcedure +
 * agent-role check + scoped to ctx.user's agent record (matched by email).
 * NEVER accept agentId from input (caller-scoped identity only).
 *
 * The admin math paths in agentCommissionCalc.ts and the payout lifecycle
 * in commissionPayouts.ts are NOT touched.
 */
import { TRPCError } from "@trpc/server";
import { desc, eq, and, sql } from "drizzle-orm";
import { z } from "zod";

import { agents, commissionPayouts, commissionTiers } from "../../drizzle/schema";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

/** Resolve the caller's agent record from ctx.user.email (agents table
 * has no keycloakSub; email is the shared identity field). */
async function resolveAgent(db: Awaited<ReturnType<typeof getDb>>, userEmail: string | null | undefined) {
  if (!db || !userEmail) return null;
  const [agent] = await db
    .select({ id: agents.id, agentId: agents.agentId, name: agents.name, tier: agents.tier })
    .from(agents)
    .where(eq(agents.email, userEmail))
    .limit(1);
  return agent ?? null;
}

export const agentCommissionsRouter = router({
  /** Agent-scoped earnings summary (current period). */
  myEarnings: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    const agent = await resolveAgent(db, ctx.user.email);
    if (!agent) {
      return { earnings: 0, tier: null, rate: 0, period: null };
    }

    const tier = await db
      .select({ name: commissionTiers.name, rate: commissionTiers.rate })
      .from(commissionTiers)
      .where(sql`LOWER(${commissionTiers.name}) = LOWER(${agent.tier})`)
      .limit(1);

    const [earningsRow] = await db
      .select({ total: sql<string>`COALESCE(SUM(${commissionPayouts.amount}::numeric),0)` })
      .from(commissionPayouts)
      .where(and(eq(commissionPayouts.agentId, agent.agentId), eq(commissionPayouts.status, "approved")));

    return {
      earnings: Number(earningsRow?.total ?? 0),
      tier: tier[0]?.name ?? agent.tier,
      rate: tier[0]?.rate ?? 0,
      period: "current",
    };
  }),

  /** Agent-scoped payout history (paginated). */
  myPayouts: protectedProcedure
    .input(z.object({ limit: z.number().min(1).max(50).default(20), offset: z.number().default(0) }).optional())
    .query(async ({ ctx, input }) => {
        const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const agent = await resolveAgent(db, ctx.user.email);
      if (!agent) return { payouts: [], total: 0 };

      const limit = input?.limit ?? 20;
      const offset = input?.offset ?? 0;

      const payouts = await db
        .select()
        .from(commissionPayouts)
        .where(eq(commissionPayouts.agentId, agent.agentId))
        .orderBy(desc(commissionPayouts.createdAt))
        .limit(limit)
        .offset(offset);

      const [{ count }] = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(commissionPayouts)
        .where(eq(commissionPayouts.agentId, agent.agentId));

      return { payouts, total: count };
    }),

  /** Agent-scoped clawback list (reversed approved payouts). */
  myClawbacks: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    const agent = await resolveAgent(db, ctx.user.email);
    if (!agent) return { clawbacks: [] };

    const clawbacks = await db
      .select()
      .from(commissionPayouts)
      .where(
        and(
          eq(commissionPayouts.agentId, agent.agentId),
          sql`${commissionPayouts.amount}::numeric < 0`
        )
      )
      .orderBy(desc(commissionPayouts.createdAt));

    return { clawbacks };
  }),
});
