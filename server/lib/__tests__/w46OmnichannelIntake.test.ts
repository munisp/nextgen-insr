/**
 * w46OmnichannelIntake.test.ts — 2026-12-05 (W46): vitest assertions for the
 * omnichannel support intake normalizer. Pure module, no mocks. Contract:
 * every provider payload normalizes to ONE canonical event with a
 * deterministic dedupe ref; malformed payloads throw with a channel-tagged
 * reason — nothing is silently defaulted; voice events carry only the REAL
 * transcript, marked "[voice]".
 */

import { describe, expect, it } from "vitest";

import {
  normalizeWhatsApp,
  normalizeSms,
  normalizeVoiceTranscript,
  normalizeEmail,
  normalizeChatwoot,
  normalizePassthrough,
  INTAKE_SUBJECT_LEN,
  INTAKE_MAX_CONTENT,
} from "../omnichannelIntake";

describe("W46 normalizeWhatsApp", () => {
  it("normalizes a Meta Cloud API message into the canonical event", () => {
    const e = normalizeWhatsApp({
      messageId: "wamid.ABC123",
      from: "+2348012345678",
      body: "My policy claim POL-100 has not been paid",
      contactName: "Ada",
    });
    expect(e.channel).toBe("whatsapp");
    expect(e.dedupeRef).toBe("INTAKE-whatsapp-wamid.ABC123");
    expect(e.phone).toBe("+2348012345678");
    expect(e.senderName).toBe("Ada");
    expect(e.subject.length).toBeLessThanOrEqual(INTAKE_SUBJECT_LEN);
  });

  it("missing body throws — fail-loud, channel-tagged", () => {
    expect(() => normalizeWhatsApp({ messageId: "wamid.X", from: "+23480", body: "" })).toThrow(
      /intake_invalid_whatsapp/
    );
  });

  it("over-long externalRef throws", () => {
    expect(() =>
      normalizeWhatsApp({ messageId: "x".repeat(129), from: "+23480", body: "hello" })
    ).toThrow();
  });
});

describe("W46 normalizeSms", () => {
  it("normalizes a Twilio-shaped SMS", () => {
    const e = normalizeSms({ messageSid: "SM999", from: "08012345678", body: "need help" });
    expect(e.channel).toBe("sms");
    expect(e.dedupeRef).toBe("INTAKE-sms-SM999");
    expect(e.senderName).toBeNull();
  });
});

describe("W46 normalizeVoiceTranscript", () => {
  it("marks the subject with the [voice] prefix — real transcript only", () => {
    const e = normalizeVoiceTranscript({
      callSid: "CA777",
      from: "+2349012345678",
      transcript: "I was told my claim would be paid yesterday",
    });
    expect(e.channel).toBe("voice");
    expect(e.subject.startsWith("[voice] ")).toBe(true);
    expect(e.dedupeRef).toBe("INTAKE-voice-CA777");
  });

  it("long transcript truncates the subject but keeps full content", () => {
    const long = "word ".repeat(100).trim();
    const e = normalizeVoiceTranscript({ callSid: "CA1", from: "+23480", transcript: long });
    expect(e.subject.length).toBeLessThanOrEqual(INTAKE_SUBJECT_LEN);
    expect(e.content).toBe(long);
  });

  it("over-max-content transcript throws — no silent truncation of content", () => {
    expect(() =>
      normalizeVoiceTranscript({ callSid: "CA1", from: "+23480", transcript: "x".repeat(INTAKE_MAX_CONTENT + 1) })
    ).toThrow(/intake_invalid_voice/);
  });
});

describe("W46 normalizeEmail", () => {
  it("normalizes inbound email; subject prefixes content honestly", () => {
    const e = normalizeEmail({
      messageId: "<abc@mail.gmail>",
      from: "ada@example.com",
      subject: "Claim not paid",
      text: "My claim POL-100 has not been paid",
    });
    expect(e.channel).toBe("email");
    expect(e.dedupeRef).toBe("INTAKE-email-<abc@mail.gmail>");
    expect(e.phone).toBe("ada@example.com");
    expect(e.content.startsWith("Subject: Claim not paid")).toBe(true);
    expect(e.subject).toBe("Claim not paid");
  });

  it("email without subject keeps raw text as content and subject", () => {
    const e = normalizeEmail({
      messageId: "mid-1", from: "t@example.com", subject: "", text: "help with billing",
    });
    expect(e.content).toBe("help with billing");
    expect(e.subject).toBe("help with billing");
  });

  it("empty text throws — fail-loud", () => {
    expect(() =>
      normalizeEmail({ messageId: "mid-2", from: "t@example.com", subject: "", text: "" })
    ).toThrow(/intake_invalid_email/);
  });
});

describe("W46 normalizeChatwoot", () => {
  it("normalizes a Chatwoot message_created webhook", () => {
    const e = normalizeChatwoot({
      messageId: "cw-msg-42",
      contactPhone: "+2348012345678",
      content: "need my claim status",
      senderName: "Ada",
    });
    expect(e.channel).toBe("chatwoot");
    expect(e.dedupeRef).toBe("INTAKE-chatwoot-cw-msg-42");
    expect(e.senderName).toBe("Ada");
  });

  it("missing contact phone throws", () => {
    expect(() =>
      normalizeChatwoot({ messageId: "cw-1", contactPhone: "", content: "hi" })
    ).toThrow(/intake_invalid_chatwoot/);
  });
});

describe("W46 normalizePassthrough", () => {
  it("ussd passthrough validates and normalizes", () => {
    const e = normalizePassthrough("ussd", {
      externalRef: "sess-123",
      phone: "08012345678",
      content: "claim status please",
    });
    expect(e.channel).toBe("ussd");
    expect(e.dedupeRef).toBe("INTAKE-ussd-sess-123");
  });

  it("web passthrough validates and normalizes", () => {
    const e = normalizePassthrough("web", {
      externalRef: "web-9",
      phone: "+2348012345678",
      content: "billing question",
      senderName: "Tunde",
    });
    expect(e.channel).toBe("web");
    expect(e.senderName).toBe("Tunde");
  });

  it("missing phone throws for passthrough too", () => {
    expect(() =>
      normalizePassthrough("web", { externalRef: "web-1", phone: "", content: "hi" })
    ).toThrow(/intake_invalid_web/);
  });
});
