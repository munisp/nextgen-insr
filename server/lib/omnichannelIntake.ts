/**
 * omnichannelIntake.ts — 2026-12-05 (W46a): provider-agnostic omnichannel
 * support intake normalizer. Inbound webhook payloads from WhatsApp (Meta
 * Cloud API shape), SMS (Twilio/Voicent-style shape) and voice-agent
 * transcription callbacks (agentic-voice: TalkAlive/Voxa/Pipecat-class
 * stacks all converge on the same terminal contract — a text transcript +
 * caller id + provider ref) are normalized into ONE canonical intake event
 * that the supportIntake router turns into a real helpdesk ticket.
 *
 * Pure: no I/O. Fail-loud validation — a malformed payload throws with a
 * channel-tagged reason; nothing is silently defaulted. Dedupe: every
 * event carries a deterministic ref `INTAKE-{channel}-{externalRef}`; the
 * DB unique index (support_intake_events) makes provider retries idempotent
 * (23505 = replay, never a duplicate ticket).
 *
 * Honesty: voice events carry only what the provider actually sent — the
 * transcript text. No fabricated sentiment, intent, or summary.
 */

export const INTAKE_CHANNELS = ["whatsapp", "sms", "voice", "email", "chatwoot", "ussd", "web"] as const;
export type IntakeChannel = (typeof INTAKE_CHANNELS)[number];

export interface CanonicalIntake {
  channel: IntakeChannel;
  /** Provider's message/call id — the idempotency key. */
  externalRef: string;
  /** Deterministic dedupe ref. */
  dedupeRef: string;
  phone: string;
  senderName: string | null;
  content: string;
  /** Ticket subject, ≤ 80 chars. */
  subject: string;
}

export const INTAKE_MAX_CONTENT = 4000;
export const INTAKE_MAX_EXTERNAL_REF = 128;
export const INTAKE_MAX_PHONE = 32;
export const INTAKE_SUBJECT_LEN = 80;

function fail(channel: string, reason: string): never {
  throw new Error(`intake_invalid_${channel}: ${reason}`);
}

function truncateSubject(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= INTAKE_SUBJECT_LEN ? flat : `${flat.slice(0, INTAKE_SUBJECT_LEN - 1)}…`;
}

function baseValidate(channel: IntakeChannel, externalRef: string, phone: string, content: string): void {
  if (!externalRef || externalRef.length > INTAKE_MAX_EXTERNAL_REF) {
    fail(channel, `externalRef missing or over ${INTAKE_MAX_EXTERNAL_REF} chars`);
  }
  if (!phone || phone.length > INTAKE_MAX_PHONE) {
    fail(channel, `phone missing or over ${INTAKE_MAX_PHONE} chars`);
  }
  if (!content || content.length > INTAKE_MAX_CONTENT) {
    fail(channel, `content missing or over ${INTAKE_MAX_CONTENT} chars`);
  }
}

function canonical(
  channel: IntakeChannel,
  externalRef: string,
  phone: string,
  senderName: string | null,
  content: string,
  subjectPrefix: string
): CanonicalIntake {
  baseValidate(channel, externalRef, phone, content);
  return {
    channel,
    externalRef,
    dedupeRef: `INTAKE-${channel}-${externalRef}`,
    phone,
    senderName,
    content,
    subject: truncateSubject(`${subjectPrefix}${content}`),
  };
}

/** WhatsApp Business Cloud API inbound message shape. */
export function normalizeWhatsApp(raw: {
  messageId: string;
  from: string;
  body: string;
  contactName?: string | null;
}): CanonicalIntake {
  return canonical("whatsapp", raw.messageId, raw.from, raw.contactName ?? null, raw.body, "");
}

/** SMS inbound webhook shape (Twilio-compatible). */
export function normalizeSms(raw: {
  messageSid: string;
  from: string;
  body: string;
}): CanonicalIntake {
  return canonical("sms", raw.messageSid, raw.from, null, raw.body, "");
}

/**
 * Agentic voice terminal callback: the STT/agent stack (Pipecat-class
 * realtime pipelines, hosted voice-AI providers) POSTs the final
 * transcript. This is the ONLY thing the platform trusts — a real
 * transcript, marked as such; the member never sees a fabricated "call
 * summary".
 */
export function normalizeVoiceTranscript(raw: {
  callSid: string;
  from: string;
  transcript: string;
}): CanonicalIntake {
  return canonical("voice", raw.callSid, raw.from, null, raw.transcript, "[voice] ");
}

/**
 * Inbound email (SendGrid/SES inbound-parse shape). The envelope sender is
 * the member key; the subject prefixes the ticket subject honestly so staff
 * see the real email subject, not a fabricated one.
 */
export function normalizeEmail(raw: {
  messageId: string;
  from: string;
  subject: string;
  text: string;
}): CanonicalIntake {
  const content = raw.subject
    ? `Subject: ${raw.subject}\n\n${raw.text}`
    : raw.text;
  baseValidate("email", raw.messageId, raw.from, content);
  return {
    channel: "email",
    externalRef: raw.messageId,
    dedupeRef: `INTAKE-email-${raw.messageId}`,
    phone: raw.from, // email sender carried in the phone/address slot
    senderName: null,
    content,
    subject: truncateSubject(raw.subject || raw.text),
  };
}

/**
 * Chatwoot self-hosted webhook (message_created): an existing Chatwoot
 * inbox on the platform's domain forwards messages here, so members'
 * Chatwoot conversations land in the SAME helpdesk case engine instead of a
 * parallel silo. Dedupe key is Chatwoot's own message id.
 */
export function normalizeChatwoot(raw: {
  messageId: string;
  contactPhone: string;
  content: string;
  senderName?: string | null;
}): CanonicalIntake {
  return canonical("chatwoot", raw.messageId, raw.contactPhone, raw.senderName ?? null, raw.content, "");
}

/** Already-canonical channels pass through with validation only. */
export function normalizePassthrough(
  channel: "ussd" | "web",
  raw: { externalRef: string; phone: string; content: string; senderName?: string | null }
): CanonicalIntake {
  return canonical(channel, raw.externalRef, raw.phone, raw.senderName ?? null, raw.content, "");
}
