/**
 * Omnibox.test.tsx — 2026-10-25 (W11-B4b): member omnibox client surface
 * over the W11-B4a memberIntent router (parseIntent / resolvePayeeHint).
 *
 * Matrix (funds-critical):
 *   2026-11-29 (DECON): the ready-airtime / ready-bill rows and the
 *   MemberBills/airtime prefill-consumption rows were deleted with the
 *   airtime/bill verticals (decon-audit REMOVE class); the instrumentation
 *   row was re-derived onto the surviving momo rail.
 *   - ready momo cash-in intent → Continue navigates to /member/airtime
 *     with the one-shot prefill stash; NO payment endpoint is ever called
 *     and nothing is auto-submitted.
 *   - clarification → the question renders inline, no navigation.
 *   - unsupported → honest message + what IS supported, no navigation.
 *   - parse error → fail-closed message, no navigation.
 *   - Prefill consumption: the MemberAirtime momo section lands the parsed
 *     values in normal form state with cash-in still locked behind the
 *     normal submit path.
 *   - Endpoint discipline: the ONLY tRPC calls the omnibox flow makes are
 *     memberIntent.parseIntent and memberUxEvents.track (ux tracking).
 *   - Instrumentation: omnibox_opened / intent_parsed (type only) /
 *     prefill_applied (rail only) / clarify_shown — scrubbed metadata.
 *
 * Boundary mock ONLY: @/lib/trpc via the shared scriptable stub;
 * sessionStorage/crypto are the real happy-dom APIs. uxTrack flushes
 * through the stubbed memberUxEvents.track mutation (harness wires the
 * REAL useUxTracking).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

vi.mock("@/lib/trpc", async () => await import("./helpers/trpcMock"));

// trackEvent spy wrapping the REAL implementation. 2026-10-25 update
// (W11-B4c-2): the 4 omnibox kinds are ACCEPTED by the server
// UX_EVENT_KINDS enum since the merged B4c-1 batch (PR #304), so they now
// pass the uxTrack enqueue boundary and flush to memberUxEvents.track —
// asserted below. The call-site assertion (kind + scrubbed metadata) stays
// as the PII-discipline probe.
vi.mock("@/lib/uxTrack", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/uxTrack")>();
  return { ...actual, trackEvent: vi.fn(actual.trackEvent) };
});

import { ReactNode } from "react";
import { Omnibox } from "@/pages/member/Omnibox";
import MemberAirtime from "@/pages/member/MemberAirtime";
import { flushUxQueue, useUxTracking, trackEvent } from "@/lib/uxTrack";
import {
  stashOmniboxPrefill,
  takeOmniboxPrefill,
  hasOmniboxPrefill,
} from "@/pages/member/omniboxPrefill";
import {
  setQuery,
  setMutation,
  getMutationCalls,
  resetTrpcMock,
} from "./helpers/trpcMock";

const trackEventMock = vi.mocked(trackEvent);

const MEMBER = {
  id: 9001,
  name: "Adaeze Test",
  email: "adaeze@example.com",
  role: "user",
};

const MOMO_PROVIDERS = {
  providers: [
    { name: "MTN MoMo" },
    { name: "Airtel Money" },
    { name: "Glo Xtra" },
    { name: "9PSB" },
  ],
  limits: { minAmountNGN: 100, maxAmountNGN: 300000, dailyLimitNGN: 1000000 },
  configured: true,
};

/** Harness wiring the REAL useUxTracking so trackEvent flushes through the
 *  stubbed memberUxEvents.track mutation (same convention as
 *  MemberInsights.test.tsx). */
function UxHarness({ children }: { children: ReactNode }) {
  useUxTracking();
  return <>{children}</>;
}

function renderOmnibox() {
  return render(
    <UxHarness>
      <Omnibox />
    </UxHarness>
  );
}

/** All ux events flushed so far (cumulative — the queue is module-global). */
async function trackedEvents() {
  let found: Array<{ flow: string; event: string; metadataJson?: Record<string, unknown> }> = [];
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await flushUxQueue();
    });
    const calls = getMutationCalls("memberUxEvents.track") as {
      events: Array<{ flow: string; event: string; metadataJson?: Record<string, unknown> }>;
    }[];
    found = calls.flatMap(c => c.events);
  }
  return found;
}

function typeAndGo(text: string) {
  fireEvent.change(screen.getByLabelText("Omnibox request"), {
    target: { value: text },
  });
  fireEvent.click(screen.getByTestId("omnibox-submit"));
}

/** Every mutation path the app called other than ux tracking. */
function nonTrackingMutationPaths(): string[] {
  // The mock records per-path; enumerate the known funds/parse paths.
  const paths = [
    "memberIntent.parseIntent",
    "memberBillPayments.pay",
    "memberBillPayments.confirmPay",
    "memberAirtime.vend",
    "memberAirtime.confirmVend",
    "memberMobileMoney.cashIn",
    "memberMobileMoney.cashOut",
    "memberMobileMoney.confirmCashIn",
    "memberClaims.fileClaim",
    "memberRenewals.requestRenewal",
  ];
  return paths.filter(p => getMutationCalls(p).length > 0);
}

beforeEach(() => {
  resetTrpcMock();
  trackEventMock.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, "", "/member/airtime");
  // Drain any leftover one-shot stash (the module slot is module-global).
  // 2026-11-29 (DECON): bill/airtime rail slots removed with the verticals.
  takeOmniboxPrefill("momo");
  setQuery("auth.me", { data: MEMBER });
  setQuery("memberMobileMoney.providers", { data: MOMO_PROVIDERS });
});
afterEach(() => cleanup());

describe("Omnibox (W11-B4b) — ready intents", () => {
  // 2026-11-29 (DECON): ready-airtime / ready-bill rows deleted with the
  // airtime/bill verticals (decon-audit REMOVE class).

  it("ready momo cash-in intent navigates to /member/airtime with the momo stash", () => {
    setMutation("memberIntent.parseIntent", {
      data: {
        result: {
          status: "ready",
          intent: { flow: "momo_cash_in", provider: "MTN MoMo", amountNGN: 10000 },
        },
        payee: null,
      },
    });
    renderOmnibox();
    typeAndGo("fund my mtn momo wallet with ₦10,000");

    expect(screen.getByTestId("omnibox-ready")).toHaveTextContent(
      "Cash in ₦10,000.00 to your MTN MoMo wallet"
    );
    fireEvent.click(screen.getByTestId("omnibox-continue"));
    expect(window.location.pathname).toBe("/member/airtime");
    expect(takeOmniboxPrefill("momo")).toEqual({
      rail: "momo",
      provider: "MTN MoMo",
      amountNGN: 10000,
    });
    expect(nonTrackingMutationPaths()).toEqual(["memberIntent.parseIntent"]);
  });

  it("navigate intent routes without any stash or payment call", () => {
    setMutation("memberIntent.parseIntent", {
      data: {
        result: {
          status: "ready",
          intent: { flow: "navigate", target: "claims_file" },
        },
        payee: null,
      },
    });
    renderOmnibox();
    typeAndGo("file a claim");
    fireEvent.click(screen.getByTestId("omnibox-continue"));
    expect(window.location.pathname).toBe("/member/claims");
    expect(hasOmniboxPrefill("momo")).toBe(false);
    expect(nonTrackingMutationPaths()).toEqual(["memberIntent.parseIntent"]);
  });
});

describe("Omnibox (W11-B4b) — clarification / unsupported / error", () => {
  it("clarification renders the question inline with option chips and never navigates or guesses", async () => {
    setMutation("memberIntent.parseIntent", {
      data: {
        result: {
          // 2026-11-29 (DECON): re-derived onto the surviving momo rail —
          // the missing field is now "provider" (airtime/bill gone).
          status: "clarification",
          flow: "momo_cash_in",
          missing: ["provider"],
          partial: { amountNGN: 2000 },
          reason: "missing_fields",
        },
        payee: null,
      },
    });
    renderOmnibox();
    typeAndGo("cash in ₦2,000 to my wallet");

    const box = screen.getByTestId("omnibox-clarify");
    expect(box).toHaveTextContent("I need a bit more detail");
    expect(box).toHaveTextContent("the provider");
    // Partials are honestly shown (the member's own typed values).
    expect(box).toHaveTextContent("amountNGN = 2000");
    // Option chips append to the input for an explicit resubmit — never
    // an auto-pick.
    fireEvent.click(screen.getByTestId("omnibox-chip-MTN MoMo"));
    expect(screen.getByLabelText("Omnibox request")).toHaveValue(
      "cash in ₦2,000 to my wallet MTN MoMo"
    );
    // No navigation, no ready card.
    expect(window.location.pathname).toBe("/member/airtime");
    expect(screen.queryByTestId("omnibox-ready")).not.toBeInTheDocument();
    expect(nonTrackingMutationPaths()).toEqual(["memberIntent.parseIntent"]);

    // clarify_shown is emitted at the call site. (2026-10-25, W11-B4c-2:
    // it is server-accepted since B4c-1 / PR #304, so it queues and
    // flushes normally — the enqueue/flush behavior for the omnibox kinds
    // is asserted in the instrumentation-discipline test below.)
    expect(
      trackEventMock.mock.calls.some(
        ([flow, event, opts]) =>
          flow === "member-omnibox" &&
          event === "clarify_shown" &&
          opts?.metadata?.flow === "momo_cash_in"
      )
    ).toBe(true);
  });

  it("unsupported renders the honest refusal plus what IS supported; no navigation", () => {
    setMutation("memberIntent.parseIntent", {
      data: {
        result: { status: "unsupported", reason: "data_bundle_not_supported" },
        payee: null,
      },
    });
    renderOmnibox();
    typeAndGo("buy 1gb data");

    const box = screen.getByTestId("omnibox-unsupported");
    expect(box).toHaveTextContent("Data bundles aren't supported");
    expect(box).toHaveTextContent("Supported: cash in to a mobile-money wallet");
    expect(window.location.pathname).toBe("/member/airtime");
    expect(nonTrackingMutationPaths()).toEqual(["memberIntent.parseIntent"]);
  });

  it("parse error fails closed: honest message, no navigation, no prefill", () => {
    setMutation("memberIntent.parseIntent", {
      error: { message: "TOO_MANY_REQUESTS" },
    });
    renderOmnibox();
    typeAndGo("buy ₦2,000 MTN airtime for 08031234567");

    expect(screen.getByTestId("omnibox-error")).toHaveTextContent(
      "couldn't read that right now"
    );
    expect(window.location.pathname).toBe("/member/airtime");
    expect(hasOmniboxPrefill("momo")).toBe(false);
    expect(nonTrackingMutationPaths()).toEqual(["memberIntent.parseIntent"]);
  });
});

describe("Omnibox (W11-B4b) — instrumentation discipline", () => {
  it("emits omnibox_opened / intent_parsed (type only) / prefill_applied (rail only) via trackEvent with scrubbed metadata, and (post-B4c-1) they now flow through the queue to memberUxEvents.track", async () => {
    setMutation("memberIntent.parseIntent", {
      data: {
        result: {
          status: "ready",
          intent: {
            flow: "momo_cash_in",
            provider: "MTN MoMo",
            amountNGN: 2000,
          },
        },
        payee: null,
      },
    });
    renderOmnibox();
    fireEvent.focus(screen.getByLabelText("Omnibox request"));
    typeAndGo("fund my mtn momo wallet with ₦2,000");
    fireEvent.click(screen.getByTestId("omnibox-continue"));

    const omniboxCalls = trackEventMock.mock.calls.filter(
      ([flow]) => flow === "member-omnibox"
    );
    const kinds = omniboxCalls.map(([, event]) => event);
    expect(kinds).toContain("omnibox_opened");
    expect(kinds).toContain("intent_parsed");
    expect(kinds).toContain("prefill_applied");

    // intent_parsed: the intent TYPE only; prefill_applied: rail only.
    const parsed = omniboxCalls.find(([, e]) => e === "intent_parsed");
    expect(parsed?.[2]?.metadata).toEqual({ intentType: "ready" });
    const applied = omniboxCalls.find(([, e]) => e === "prefill_applied");
    expect(applied?.[2]?.metadata).toEqual({ rail: "momo" });

    // Scrub sweep: no call may carry the raw text / amount / phone.
    for (const call of omniboxCalls) {
      const blob = JSON.stringify(call[2]?.metadata ?? {});
      expect(blob).not.toContain("2000");
      expect(blob).not.toContain("MTN MoMo");
    }

    // Boundary discipline (2026-10-25, W11-B4c-2 update): the server enum
    // ACCEPTS the 4 omnibox kinds since the B4c-1 batch (merged PR #304),
    // so they are now queued and flushed to memberUxEvents.track — with the
    // same scrubbed metadata asserted above (the no-PII sweep covers both
    // the trackEvent calls and what actually lands on the wire).
    const flushed = await trackedEvents();
    const flushedKinds = flushed.map((e) => e.event);
    expect(flushedKinds).toContain("omnibox_opened");
    expect(flushedKinds).toContain("intent_parsed");
    expect(flushedKinds).toContain("prefill_applied");
    for (const e of flushed) {
      const blob = JSON.stringify(e.metadataJson ?? {});
      expect(blob).not.toContain("2000");
      expect(blob).not.toContain("MTN MoMo");
    }
  });
});

describe("Omnibox (W11-B4b) — prefill consumption (PREFILL-ONLY)", () => {
  // 2026-11-29 (DECON): MemberBills / airtime prefill-consumption rows
  // deleted with the bill/airtime verticals.

  it("MemberAirtime momo section lands the stashed cash-in draft; no cash-in is auto-submitted", () => {
    stashOmniboxPrefill({
      rail: "momo",
      provider: "MTN MoMo",
      amountNGN: 10000,
    });
    render(<MemberAirtime />);

    expect(screen.getByLabelText("Cash amount (NGN)")).toHaveValue("10000");
    expect(screen.getByTestId("prefill-hint-momo")).toHaveTextContent(
      "Prefilled from your omnibox request"
    );
    expect(hasOmniboxPrefill("momo")).toBe(false);
    expect(getMutationCalls("memberMobileMoney.cashIn")).toEqual([]);
    expect(getMutationCalls("memberMobileMoney.cashOut")).toEqual([]);
  });
});
