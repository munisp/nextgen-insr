/**
 * memberIntentParser.test.ts — W11-B4a (2026-10-24)
 *
 * Unit tests for the deterministic omnibox intent parser
 * (server/lib/memberIntentParser.ts). PURE parser → no DB, no PGlite, no
 * mocks anywhere (there is nothing to mock: the module is side-effect
 * free). Every case asserts the full result shape — several are
 * non-vacuous mutant probes (k-multiplier off, comma-strip off, ported-
 * prefix inference, alias-table misses) that go RED if the grammar moves.
 */
import { describe, expect, it } from "vitest";

import {
  extractPhones,
  parseMemberIntent,
} from "../memberIntentParser";

describe("DECON removed rails — honest unsupported (2026-11-29)", () => {
  // 2026-11-29 (DECON): the airtime_vend / bill_pay rails were removed as
  // non-insurance verticals (decon-audit REMOVE class). The pre-DECON
  // airtime/bill describe blocks were deleted with them; the amount/phone
  // grammar probes that used those phrasings were re-derived onto the
  // surviving momo rail (see "verifier adversarial probes"). These pins
  // assert the removal contract: airtime/bill phrasing parses to
  // `unsupported`, NEVER a guess and never a phantom ready intent.
  it("airtime phrasing → unsupported (rail removed)", () => {
    expect(
      parseMemberIntent("buy 500 mtn airtime for 08031234567")
    ).toEqual({ status: "unsupported", reason: "no_supported_intent_detected" });
  });

  it("bill phrasing → unsupported (rail removed)", () => {
    expect(
      parseMemberIntent("pay ikeja electric 5000 meter 0451234567")
    ).toEqual({ status: "unsupported", reason: "no_supported_intent_detected" });
  });

  it("airtime phrasing NEVER returns a ready intent", () => {
    const r = parseMemberIntent("send 5k mtn airtime to 08031234567");
    expect(r.status).not.toBe("ready");
    expect(r.status).not.toBe("clarification");
  });
});

describe("momo cash-in rail", () => {
  it("mtn momo cash-in happy path", () => {
    expect(parseMemberIntent("cash in 20000 to my mtn momo wallet")).toEqual({
      status: "ready",
      intent: { flow: "momo_cash_in", provider: "MTN MoMo", amountNGN: 20000 },
    });
  });

  it("airtel money + ₦ amount", () => {
    const r = parseMemberIntent("fund my airtel money wallet with ₦15,000");
    expect(r).toMatchObject({ status: "ready" });
    if (r.status === "ready" && r.intent.flow === "momo_cash_in") {
      expect(r.intent.provider).toBe("Airtel Money");
      expect(r.intent.amountNGN).toBe(15000);
    }
  });

  it("glo xtra + k suffix", () => {
    expect(parseMemberIntent("top up my glo xtra wallet 5k")).toMatchObject({
      status: "ready",
    });
  });

  it("9psb provider", () => {
    expect(parseMemberIntent("cash in 2k to my 9psb wallet")).toMatchObject({
      status: "ready",
      intent: { provider: "9PSB" },
    });
  });

  it("missing provider → clarification", () => {
    const r = parseMemberIntent("cash in 5000 to my wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") expect(r.missing).toContain("provider");
  });

  it("opay → honest unsupported (provider not on the rail)", () => {
    const r = parseMemberIntent("cash in 20k to my opay wallet 08031234567");
    expect(r).toEqual({
      status: "unsupported",
      reason: "provider_not_supported:opay",
    });
  });

  it("palmpay → honest unsupported", () => {
    const r = parseMemberIntent("fund my palmpay wallet 3000");
    expect(r).toEqual({
      status: "unsupported",
      reason: "provider_not_supported:palmpay",
    });
  });

  it("momo floor ₦100 enforced", () => {
    const r = parseMemberIntent("cash in 50 naira to my mtn momo wallet");
    expect(r.status).toBe("clarification");
  });

  it("momo ceiling ₦300,000 enforced", () => {
    const r = parseMemberIntent("cash in 300001 naira to my mtn momo wallet");
    expect(r.status).toBe("clarification");
  });

  it("wallet phone in text is NOT extracted (caller's phone is session-side)", () => {
    const r = parseMemberIntent("cash in 20000 to my mtn momo wallet 08031234567");
    expect(r).toMatchObject({ status: "ready" });
    if (r.status === "ready") {
      expect(JSON.stringify(r.intent)).not.toContain("08031234567");
    }
  });
});

describe("navigate intents", () => {
  it("'file a claim' → claims_file navigation, no payload fabricated", () => {
    expect(parseMemberIntent("file a claim")).toEqual({
      status: "ready",
      intent: { flow: "navigate", target: "claims_file" },
    });
  });

  it("'report a claim' synonym", () => {
    expect(parseMemberIntent("I want to report a claim")).toEqual({
      status: "ready",
      intent: { flow: "navigate", target: "claims_file" },
    });
  });

  it("'renew my car policy' → policy_renewal navigation", () => {
    expect(parseMemberIntent("renew my car policy")).toEqual({
      status: "ready",
      intent: { flow: "navigate", target: "policy_renewal" },
    });
  });

  it("'extend my cover' synonym", () => {
    expect(parseMemberIntent("extend my cover")).toEqual({
      status: "ready",
      intent: { flow: "navigate", target: "policy_renewal" },
    });
  });
});

describe("unsupported — honesty boundary", () => {
  it("bank transfer → unsupported, never fabricated", () => {
    expect(parseMemberIntent("transfer 5000 to my bank account")).toEqual({
      status: "unsupported",
      reason: "bank_transfer_not_supported",
    });
  });

  it("data bundle → unsupported (no data-bundle rail exists)", () => {
    expect(parseMemberIntent("buy 1gb data for 08031234567")).toEqual({
      status: "unsupported",
      reason: "data_bundle_not_supported",
    });
  });

  it("momo cash out → unsupported", () => {
    expect(parseMemberIntent("cash out 5000 from my momo wallet")).toEqual({
      status: "unsupported",
      reason: "momo_cash_out_not_supported",
    });
  });

  it("gibberish → unsupported", () => {
    expect(parseMemberIntent("hello there")).toEqual({
      status: "unsupported",
      reason: "no_supported_intent_detected",
    });
  });

  it("empty input → unsupported", () => {
    expect(parseMemberIntent("   ")).toEqual({
      status: "unsupported",
      reason: "empty_input",
    });
  });

  it("injection-ish input → plain clarification, nothing executed/echoed (2026-11-29 DECON: re-derived onto momo rail)", () => {
    const r = parseMemberIntent("cash in to my mtn momo wallet'; DROP TABLE users; --");
    expect(r.status).toBe("clarification");
    expect(JSON.stringify(r)).not.toContain("DROP TABLE");
  });

  it("overlong input → unsupported (280 char cap)", () => {
    expect(parseMemberIntent("buy airtime ".padEnd(400, "x"))).toEqual({
      status: "unsupported",
      reason: "input_too_long",
    });
  });
});

describe("helpers", () => {
  it("extractPhones handles all three Nigerian formats", () => {
    expect(extractPhones("a 08031234567 b +2348033123456 c 2349051234567")).toEqual([
      "08031234567",
      "08033123456",
      "09051234567",
    ]);
  });

  it("extractPhones rejects non-Nigerian/short numbers", () => {
    expect(extractPhones("call 12345 or 0401234567")).toEqual([]);
  });

  // 2026-11-29 (DECON): resolveBillerAlias test removed with the biller
  // alias table (bill-pay vertical deleted).
});

describe("verifier adversarial probes (2026-10-24)", () => {
  // 2026-11-29 (DECON): probes that used airtime/bill phrasing to exercise
  // the amount/phone grammar were re-derived onto the surviving momo rail
  // (KEEP) so the grammar checks retain full teeth; probes specific to the
  // removed rails (F3c, F4a-c, biller conflict) were deleted with them.
  // Finding 1 — meter-as-amount via ₦ suffix.
  it("F1a: '123456 ₦5000 <meter>' → clarification, never ready ₦123,456", () => {
    const r = parseMemberIntent("cash in 123456 ₦5000 to my mtn momo wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") {
      expect(r.reason).toBe("ambiguous_amounts");
      expect(r.partial.amountNGN).toBeUndefined();
    }
    expect(JSON.stringify(r)).not.toContain("123456\"");
  });

  it("F1b: '400 ₦5000 <meter>' → clarification, never ready ₦400", () => {
    const r = parseMemberIntent("cash in 400 ₦5000 to my mtn momo wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "ready") throw new Error("must never be ready");
  });

  // Finding 2 — conflicting amounts, no precedence discarding.
  it("F2a: explicit k + trailing bare amount → ambiguous clarification", () => {
    const r = parseMemberIntent(
      "cash in 5k to my mtn momo wallet abeg, that's 6000"
    );
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") {
      expect(r.reason).toBe("ambiguous_amounts");
      expect(r.partial.amountNGN).toBeUndefined(); // no silent 5000
    }
  });

  it("F2b: explicit ₦ + trailing bare 'balance' figure → clarification", () => {
    const r = parseMemberIntent(
      "cash in ₦5000 to my mtn momo wallet balance 6000"
    );
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") expect(r.reason).toBe("ambiguous_amounts");
  });

  // Finding 3 — negatives never absoluted.
  it("F3a: bare negative '-500' → clarification (missing amount)", () => {
    const r = parseMemberIntent("cash in -500 to my mtn momo wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") {
      expect(r.missing).toContain("amount");
      expect(r.partial.amountNGN).toBeUndefined(); // never +500
    }
  });

  it("F3b: '₦-500' → clarification", () => {
    const r = parseMemberIntent("cash in ₦-500 to my mtn momo wallet");
    expect(r.status).toBe("clarification");
    expect(JSON.stringify(r)).not.toContain("500");
  });

  it("F3d: negative on momo rail → clarification", () => {
    const r = parseMemberIntent("cash in -5000 to my mtn momo wallet");
    expect(r.status).toBe("clarification");
  });

  // Finding 4 — conflicting networks: DELETED 2026-11-29 (DECON) with the
  // airtime rail; there is no network field on any surviving rail.

  // Finding 5 — momo provider hijack.
  it("F5a: 'airtel momo' → Airtel Money (not MTN MoMo)", () => {
    const r = parseMemberIntent("cash in 5000 to my airtel momo wallet");
    expect(r).toEqual({
      status: "ready",
      intent: { flow: "momo_cash_in", provider: "Airtel Money", amountNGN: 5000 },
    });
  });

  it("F5b: 'glo momo' → Glo Xtra", () => {
    const r = parseMemberIntent("cash in 5000 to my glo momo wallet");
    expect(r).toEqual({
      status: "ready",
      intent: { flow: "momo_cash_in", provider: "Glo Xtra", amountNGN: 5000 },
    });
  });

  it("F5c: bare 'momo' still → MTN MoMo", () => {
    const r = parseMemberIntent("cash in 5000 to my momo wallet");
    expect(r).toEqual({
      status: "ready",
      intent: { flow: "momo_cash_in", provider: "MTN MoMo", amountNGN: 5000 },
    });
  });

  it("F5d: two distinct wallet brands → conflicting_providers", () => {
    const r = parseMemberIntent("cash in 5000 to my airtel money and 9psb wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") {
      expect(r.reason).toBe("conflicting_providers");
      expect(r.partial.provider).toBeUndefined();
    }
  });

  // Finding 6 — phone inside longer digit runs.
  it("F6a: '108031234567' is NOT a phone", () => {
    expect(extractPhones("ref 108031234567 ok")).toEqual([]);
  });

  it("F6b: '008031234567' is NOT a phone", () => {
    expect(extractPhones("id 008031234567")).toEqual([]);
  });

  it("F6c (re-derived 2026-11-29 DECON): 12-digit run with airtime phrasing → unsupported, never a phone split", () => {
    const r = parseMemberIntent("buy 500 mtn airtime for 108031234567");
    expect(r.status).toBe("unsupported");
    expect(JSON.stringify(r)).not.toContain("108031234567\"");
  });

  // Finding 7 — malformed comma/dot garbage.
  it("F7a: '1,00,0' → clarification, never 1000", () => {
    const r = parseMemberIntent("cash in 1,00,0 to my mtn momo wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") expect(r.partial.amountNGN).toBeUndefined();
  });

  it("F7b: '5.5.5k' → clarification, never 5000", () => {
    const r = parseMemberIntent("cash in 5.5.5k to my mtn momo wallet");
    expect(r.status).toBe("clarification");
    if (r.status === "clarification") expect(r.partial.amountNGN).toBeUndefined();
  });

  it("F7c (re-derived 2026-11-29 DECON): strict grouping still parses on momo", () => {
    const r = parseMemberIntent("cash in ₦299,999 to my mtn momo wallet");
    expect(r).toMatchObject({ status: "ready" });
    if (r.status === "ready" && r.intent.flow === "momo_cash_in") {
      expect(r.intent.amountNGN).toBe(299_999);
    }
  });

  // 2026-11-29 (DECON): "biller conflict" spot-check deleted with the bill
  // rail (no biller field survives).

  it("provider-code adjacency: '9psb' never leaks a bare '9' amount", () => {
    const r = parseMemberIntent("cash in 2k to my 9psb wallet");
    expect(r).toEqual({
      status: "ready",
      intent: { flow: "momo_cash_in", provider: "9PSB", amountNGN: 2000 },
    });
  });
});
