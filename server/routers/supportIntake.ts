/**
 * supportIntake.ts — 2026-12-05 (W46): omnichannel support intake router.
 *
 * THE terminal webhook surface for WhatsApp / SMS / agentic-voice support
 * channels. Every channel normalizes through server/lib/omnichannelIntake.ts
 * (fail-loud validation, deterministic dedupe ref) into ONE canonical event,
 * then this router turns it into a REAL helpdesk ticket — chat_sessions +
 * chat_messages, the same tables memberHelpDesk and staff helpDesk read, so
 * a WhatsApp message and a PWA ticket live in ONE case-management engine.
 *
 * Idempotency: providers retry webhooks. The (channel, external_ref) unique
 * index on support_intake_events makes a retry return the ORIGINAL session
 * (replayed:true) — never a duplicate ticket.
 *
 * Fail-closed honesty:
 *   - unknown phone → accepted:false, NO orphan ticket is created. A
 *     support channel only works against a registered member; guest intake
 *     would create unowned tickets nobody can resolve;
 *   - no DB → INTERNAL_SERVER_ERROR;
 *   - voice events store the REAL transcript, marked "[voice]" — nothing
 *     fabricates a call summary.
 *
 * Auth: serviceAuth (same gate as ussdChannel) — channel providers carry
 * a service credential, never member JWTs.
 */
import { randomUUID } from "node:crypto";

import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  chatMessages,
  chatSessions,
  customers,
} from "../../drizzle/schema";
import { supportIntakeEvents } from "../../drizzle/schema.w10a";
import { publicProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import {
  INTAKE_CHANNELS,
  normalizeChatwoot,
  normalizeEmail,
  normalizePassthrough,
  normalizeSms,
  normalizeVoiceTranscript,
  normalizeWhatsApp,
  type CanonicalIntake,
} from "../lib/omnichannelIntake";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Service-credential gate (ussdChannel.ussdServiceProcedure pattern). */
const supportServiceProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.serviceAuth !== true) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Support intake requires service authentication",
    });
  }
  return next({ ctx });
});

async function requireDb(): Promise<Db> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

/** Contact → customer.id. Phone channels use the ussdChannel
 * resolveMemberByPhone pattern (Nigerian format candidates); email channel
 * resolves on customers.email (exact, case-insensitive). No match → null,
 * caller decides — never throws. */
async function resolveCustomerByContact(
  d: Db,
  channel: CanonicalIntake["channel"],
  contact: string
): Promise<number | null> {
  if (channel === "email") {
    const rows = await d
      .select({ id: customers.id })
      .from(customers)
      .where(sql`lower(${customers.email}) = lower(${contact})`)
      .limit(1);
    return rows[0]?.id ?? null;
  }
  const digits = contact.replace(/[^\d+]/g, "");
  const local = digits.replace(/^\+?234/, "0");
  const candidates = Array.from(
    new Set([contact, digits, `+${digits}`, local, `+234${local.slice(1)}`, `234${local.slice(1)}`])
  );
  const rows = await d
    .select({ id: customers.id })
    .from(customers)
    .where(inArray(customers.phone, candidates))
    .limit(1);
  return rows[0]?.id ?? null;
}

export interface IngestResult {
  accepted: boolean;
  reason?: string;
  replayed?: boolean;
  sessionRef?: string;
  sessionId?: number;
  channel?: string;
}

/** Core ingest: dedupe → member → session + first message, in that order. */
async function ingestCore(d: Db, event: CanonicalIntake): Promise<IngestResult> {
  // Replay check first: a provider retry returns the original ticket.
  const [prior] = await d
    .select({ sessionId: supportIntakeEvents.sessionId })
    .from(supportIntakeEvents)
    .where(
      and(
        eq(supportIntakeEvents.channel, event.channel),
        eq(supportIntakeEvents.externalRef, event.externalRef)
      )
    )
    .limit(1);
  if (prior) {
    const [sess] = await d
      .select({ sessionRef: chatSessions.sessionRef })
      .from(chatSessions)
      .where(eq(chatSessions.id, prior.sessionId))
      .limit(1);
    return {
      accepted: true,
      replayed: true,
      sessionId: prior.sessionId,
      sessionRef: sess?.sessionRef,
      channel: event.channel,
    };
  }

  const customerId = await resolveCustomerByContact(d, event.channel, event.phone);
  if (customerId == null) {
    return { accepted: false, reason: event.channel === "email" ? "unknown_member_email" : "unknown_member_phone", channel: event.channel };
  }

  const sessionRef = randomUUID().replace(/-/g, "").slice(0, 32);
  const [session] = await d
    .insert(chatSessions)
    .values({
      sessionRef,
      agentId: customerId, // party-column convention (memberHelpDesk header)
      category: event.channel,
      subject: event.subject,
      status: "open",
    })
    .returning({ id: chatSessions.id });
  await d.insert(chatMessages).values({
    sessionId: session.id,
    senderType: "agent", // account-party side of a support chat (memberHelpDesk convention)
    senderName: event.senderName ?? undefined,
    content: `[${event.channel}] ${event.content}`,
  });
  try {
    await d.insert(supportIntakeEvents).values({
      channel: event.channel,
      externalRef: event.externalRef,
      dedupeRef: event.dedupeRef,
      phone: event.phone,
      senderName: event.senderName,
      content: event.content,
      sessionId: session.id,
      status: "received",
    });
  } catch (err) {
    // 23505 = a concurrent twin of this webhook beat us to the insert —
    // idempotent, the twin's ticket stands. Any other error is LOUD.
    const pgErr = err as { code?: string };
    if (pgErr?.code !== "23505") {
      console.error("[supportIntake-LOUD] intake ledger insert failed:", err);
      throw err;
    }
    return { accepted: true, replayed: true, sessionId: session.id, sessionRef, channel: event.channel };
  }
  return { accepted: true, replayed: false, sessionId: session.id, sessionRef, channel: event.channel };
}

export const supportIntakeRouter = router({
  /** WhatsApp Business Cloud API inbound message. */
  ingestWhatsApp: supportServiceProcedure
    .input(
      z.object({
        messageId: z.string().min(1).max(128),
        from: z.string().min(1).max(32),
        body: z.string().min(1).max(4000),
        contactName: z.string().max(128).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const d = await requireDb();
      return ingestCore(d, normalizeWhatsApp(input));
    }),

  /** SMS inbound webhook (Twilio-compatible shape). */
  ingestSms: supportServiceProcedure
    .input(
      z.object({
        messageSid: z.string().min(1).max(128),
        from: z.string().min(1).max(32),
        body: z.string().min(1).max(4000),
      })
    )
    .mutation(async ({ input }) => {
      const d = await requireDb();
      return ingestCore(d, normalizeSms(input));
    }),

  /** Agentic voice terminal callback: final STT transcript. */
  ingestVoiceTranscript: supportServiceProcedure
    .input(
      z.object({
        callSid: z.string().min(1).max(128),
        from: z.string().min(1).max(32),
        transcript: z.string().min(1).max(4000),
      })
    )
    .mutation(async ({ input }) => {
      const d = await requireDb();
      return ingestCore(d, normalizeVoiceTranscript(input));
    }),

  /** Inbound email (SendGrid/SES inbound-parse). The sender address is the
   * member key — carried in the phone/address slot of the canonical event. */
  ingestEmail: supportServiceProcedure
    .input(
      z.object({
        messageId: z.string().min(1).max(128),
        from: z.string().min(1).max(32),
        subject: z.string().max(256).default(""),
        text: z.string().min(1).max(4000),
      })
    )
    .mutation(async ({ input }) => {
      const d = await requireDb();
      return ingestCore(d, normalizeEmail(input));
    }),

  /** Chatwoot self-hosted message_created webhook — a Chatwoot inbox on the
   * platform's domain lands in the SAME case engine, not a parallel silo.
   * The member key is the Chatwoot contact phone. */
  ingestChatwoot: supportServiceProcedure
    .input(
      z.object({
        messageId: z.string().min(1).max(128),
        contactPhone: z.string().min(1).max(32),
        content: z.string().min(1).max(4000),
        senderName: z.string().max(128).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const d = await requireDb();
      return ingestCore(
        d,
        normalizeChatwoot({
          messageId: input.messageId,
          contactPhone: input.contactPhone,
          content: input.content,
          senderName: input.senderName ?? null,
        })
      );
    }),

  /** USSD/web passthrough with the same dedupe discipline. */
  ingestPassthrough: supportServiceProcedure
    .input(
      z.object({
        channel: z.enum(["ussd", "web"]),
        externalRef: z.string().min(1).max(128),
        phone: z.string().min(1).max(32),
        content: z.string().min(1).max(4000),
        senderName: z.string().max(128).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const d = await requireDb();
      return ingestCore(
        d,
        normalizePassthrough(input.channel, {
          externalRef: input.externalRef,
          phone: input.phone,
          content: input.content,
          senderName: input.senderName ?? null,
        })
      );
    }),

  /** Channel catalogue — the honest list of supported intake channels. */
  channels: supportServiceProcedure.query(() => ({ channels: [...INTAKE_CHANNELS] })),
});
