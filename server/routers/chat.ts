import { TRPCError } from "@trpc/server";
import { eq, desc, and, sql, count } from "drizzle-orm";
import { z } from "zod";

import { chatSessions, chatMessages, auditLog, systemConfig } from "../../drizzle/schema";
import { chatCannedResponses } from "../../drizzle/schema.w10a";
import {
  loadChatwootConfig,
  postChatwootMessage,
  ChatwootNotConfiguredError,
  ChatwootSendError,
} from "../lib/chatwootOutbound";
import { router, protectedProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { getIO } from "../socketSingleton";

export const chatRouter = router({
  startSession: protectedProcedure
    .input(
      z.object({
        subject: z.string().optional(),
        category: z.string().optional(),
        agentId: z.number().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      const [session] = await db
        .insert(chatSessions)
        .values({
          status: "open",
          agentId: input.agentId,
          subject: input.subject,
          category: input.category,
        } as any)
        .returning();
      await db.insert(auditLog).values({
        action: "chat_session_started",
        resource: "chat_sessions",
        resourceId: String(session.id),
        status: "success",
        metadata: {},
      } as any);
      return session;
    }),

  sendMessage: protectedProcedure
    .input(
      z.object({
        sessionId: z.number(),
        content: z.string(),
        senderType: z.enum(["agent", "support", "system"]).default("support"),
        senderName: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      const [msg] = await db
        .insert(chatMessages)
        .values({
          sessionId: input.sessionId,
          content: input.content,
          senderType: input.senderType,
          senderName: input.senderName,
        } as any)
        .returning();
      const io = getIO();
      if (io) {
        io.of("/chat")
          .to(`session:${input.sessionId}`)
          .emit("chat:message", msg);
      }
      return msg;
    }),

  getMessages: protectedProcedure
    .input(z.object({ sessionId: z.number(), limit: z.number().default(100) }))
    .query(async ({ input }) => {
      const db = (await getDb())!;
      const messages = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, input.sessionId))
        .orderBy(chatMessages.createdAt)
        .limit(input.limit);
      return messages;
    }),

  listSessions: protectedProcedure
    .input(
      z
        .object({
          limit: z.number().default(50),
          status: z
            .enum(["open", "assigned", "resolved", "escalated"])
            .optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = (await getDb())!;
      const rows = input?.status
        ? await db
            .select()
            .from(chatSessions)
            .where(eq(chatSessions.status, input.status))
            .orderBy(desc(chatSessions.createdAt))
            .limit(input?.limit ?? 50)
        : await db
            .select()
            .from(chatSessions)
            .orderBy(desc(chatSessions.createdAt))
            .limit(input?.limit ?? 50);
      return { sessions: rows, total: rows.length };
    }),

  closeSession: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      await db
        .update(chatSessions)
        .set({ status: "resolved" })
        .where(eq(chatSessions.id, input.id));
      await db.insert(auditLog).values({
        action: "chat_session_closed",
        resource: "chat_sessions",
        resourceId: String(input.id),
        status: "success",
        metadata: {},
      });
      return { success: true };
    }),

  adminListSessions: protectedProcedure
    .input(
      z
        .object({
          status: z
            .enum(["open", "assigned", "resolved", "escalated"])
            .optional(),
          limit: z.number().default(100),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = (await getDb())!;
      const rows = input?.status
        ? await db
            .select()
            .from(chatSessions)
            .where(eq(chatSessions.status, input.status))
            .orderBy(desc(chatSessions.createdAt))
            .limit(input?.limit ?? 100)
        : await db
            .select()
            .from(chatSessions)
            .orderBy(desc(chatSessions.createdAt))
            .limit(input?.limit ?? 100);
      return { sessions: rows, total: rows.length };
    }),

  adminGetMessages: protectedProcedure
    .input(z.object({ sessionId: z.number() }))
    .query(async ({ input }) => {
      const db = (await getDb())!;
      const messages = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, input.sessionId))
        .orderBy(chatMessages.createdAt)
        .limit(500);
      return messages;
    }),

  adminDeleteSession: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      await db.delete(chatMessages).where(eq(chatMessages.sessionId, input.id));
      await db.delete(chatSessions).where(eq(chatSessions.id, input.id));
      return { success: true };
    }),

  adminStats: protectedProcedure.query(async () => {
    const db = (await getDb())!;
    const [total] = await db.select({ value: count() }).from(chatSessions);
    const [open] = await db
      .select({ value: count() })
      .from(chatSessions)
      .where(eq(chatSessions.status, "open"));
    const [assigned] = await db
      .select({ value: count() })
      .from(chatSessions)
      .where(eq(chatSessions.status, "assigned"));
    const [escalated] = await db
      .select({ value: count() })
      .from(chatSessions)
      .where(eq(chatSessions.status, "escalated"));
    const [resolved] = await db
      .select({ value: count() })
      .from(chatSessions)
      .where(eq(chatSessions.status, "resolved"));
    return {
      totalSessions: Number(total.value),
      openSessions: Number(open.value),
      assignedSessions: Number(assigned.value),
      escalatedSessions: Number(escalated.value),
      resolvedSessions: Number(resolved.value),
    };
  }),

  adminAssignSession: protectedProcedure
    .input(z.object({ sessionId: z.number(), supportAgentName: z.string() }))
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      await db
        .update(chatSessions)
        .set({
          status: "assigned",
          supportAgentName: input.supportAgentName,
        } as any)
        .where(eq(chatSessions.id, input.sessionId));
      return { success: true };
    }),

  adminReply: protectedProcedure
    .input(
      z.object({
        sessionId: z.number(),
        content: z.string(),
        senderName: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      const [msg] = await db
        .insert(chatMessages)
        .values({
          sessionId: input.sessionId,
          content: input.content,
          senderType: "support",
          senderName: input.senderName ?? "Admin",
        } as any)
        .returning();
      const io = getIO();
      if (io) {
        io.of("/chat")
          .to(`session:${input.sessionId}`)
          .emit("chat:message", msg);
      }
      return msg;
    }),

  adminEscalate: protectedProcedure
    .input(z.object({ sessionId: z.number(), reason: z.string().optional() }))
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      await db
        .update(chatSessions)
        .set({ status: "escalated" })
        .where(eq(chatSessions.id, input.sessionId));
      await db.insert(auditLog).values({
        action: "chat_session_escalated",
        resource: "chat_sessions",
        resourceId: String(input.sessionId),
        status: "success",
        metadata: { reason: input.reason },
      } as any);
      return { success: true };
    }),

  adminResolve: protectedProcedure
    .input(z.object({ sessionId: z.number() }))
    .mutation(async ({ input }) => {
      const db = (await getDb())!;
      await db
        .update(chatSessions)
        .set({ status: "resolved" })
        .where(eq(chatSessions.id, input.sessionId));
      return { success: true };
    }),

  // ── W49 (2026-12-05): Chatwoot-parity inbox gaps ────────────────────────

  /**
   * SLA config: first-response SLA in minutes from system_config key
   * chat.firstResponseSlaMinutes. Default 60 when the key is absent;
   * malformed value fails LOUD (never silently assume).
   */
  adminSlaConfig: protectedProcedure.query(async () => {
    const db = (await getDb())!;
    const [row] = await db
      .select({ value: systemConfig.value })
      .from(systemConfig)
      .where(eq(systemConfig.key, "chat.firstResponseSlaMinutes"))
      .limit(1);
    if (!row) return { slaMinutes: 60, source: "default" as const };
    const n = Number(row.value);
    if (!Number.isFinite(n) || n <= 0 || n > 43200) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `chat.firstResponseSlaMinutes malformed: ${row.value}`,
      });
    }
    return { slaMinutes: n, source: "config" as const };
  }),

  /**
   * SLA breaches: OPEN sessions older than the SLA with NO staff reply
   * (no chat_messages row with senderType='support') — the "unanswered
   * beyond SLA" definition. Honest: assigned-but-unanswered counts too.
   */
  adminSlaBreaches: protectedProcedure.query(async () => {
    const db = (await getDb())!;
    const [row] = await db
      .select({ value: systemConfig.value })
      .from(systemConfig)
      .where(eq(systemConfig.key, "chat.firstResponseSlaMinutes"))
      .limit(1);
    let slaMinutes = 60;
    if (row) {
      const n = Number(row.value);
      if (!Number.isFinite(n) || n <= 0 || n > 43200) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `chat.firstResponseSlaMinutes malformed: ${row.value}`,
        });
      }
      slaMinutes = n;
    }
    const cutoff = new Date(Date.now() - slaMinutes * 60 * 1000);
    const openOld = await db
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(eq(chatSessions.status, "open"), sql`${chatSessions.createdAt} < ${cutoff}`))
      .limit(500);
    const breached: number[] = [];
    for (const s of openOld) {
      const [reply] = await db
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(and(eq(chatMessages.sessionId, s.id), eq(chatMessages.senderType, "support")))
        .limit(1);
      if (!reply) breached.push(s.id);
    }
    return { slaMinutes, breachedSessionIds: breached, count: breached.length };
  }),

  /** Canned response library (real staff content — seeded empty). */
  adminCannedResponses: protectedProcedure.query(async () => {
    const db = (await getDb())!;
    const rows = await db
      .select()
      .from(chatCannedResponses)
      .orderBy(desc(chatCannedResponses.id))
      .limit(200);
    return rows;
  }),

  adminCreateCannedResponse: protectedProcedure
    .input(z.object({ title: z.string().min(1).max(128), content: z.string().min(1).max(2000) }))
    .mutation(async ({ input, ctx }) => {
      const db = (await getDb())!;
      const [row] = await db
        .insert(chatCannedResponses)
        .values({ title: input.title, content: input.content, createdBy: ctx.user?.name ?? null })
        .returning();
      await db.insert(auditLog).values({
        action: "chat_canned_response_created",
        resource: "chat_canned_responses",
        resourceId: String(row.id),
        status: "success",
        metadata: { title: input.title },
      } as any);
      return row;
    }),

  /**
   * Outbound Chatwoot sync: post a staff message BACK to a Chatwoot
   * conversation (W46 inbound-only gap). conversationId must be the REAL
   * Chatwoot conversation id; fail-closed when unconfigured; audit row on
   * success; provider errors propagate (never fabricated success).
   */
  chatwootSend: protectedProcedure
    .input(
      z.object({
        conversationId: z.number().int().positive(),
        content: z.string().min(1).max(4000),
        sessionId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ input }) => {
      let config;
      try {
        config = loadChatwootConfig(process.env);
      } catch (err) {
        if (err instanceof ChatwootNotConfiguredError) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
        }
        throw err;
      }
      let result;
      try {
        result = await postChatwootMessage(config, input.conversationId, input.content);
      } catch (err) {
        if (err instanceof ChatwootSendError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
      const db = (await getDb())!;
      await db.insert(auditLog).values({
        action: "chatwoot_outbound_sent",
        resource: "chatwoot_conversations",
        resourceId: String(input.conversationId),
        status: "success",
        metadata: { providerMessageId: result.providerMessageId, sessionId: input.sessionId ?? null },
      } as any);
      return result;
    }),
});
