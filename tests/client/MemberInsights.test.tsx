/**
 * MemberInsights.test.tsx — 2026-10-24 (W11-B3b): Phase 3 client surfaces
 * over the W11-B3a memberInsights router:
 *   - NextActionsPanel (MemberLayout): top-3 ranked render, explain text,
 *     per-type CTA hrefs, recommendation_accepted / _dismissed /
 *     _dismissed_forever tracking, sessionStorage + localStorage dismissal,
 *     empty → hidden, error → silent degrade.
 *   2026-11-29 (DECON): the two anomaly soft-confirm describes were deleted
 *   with the bill/airtime verticals (the client gate hooks lived only in
 *   the removed Pay/Buy forms; insightsGuards.tsx deleted the same wave).
 *   The NextActionsPanel rows now render on the retained MemberAirtime
 *   (momo) page; recurring candidates on removed rails are hidden
 *   fail-closed — asserted below.
 *   - Anomaly soft-confirm gate (MemberBills Pay, MemberAirtime Buy): an
 *     anomalous verdict requires the explicit extra tap before the funds
 *     mutation fires; anomalous:false and check errors proceed normally.
 *   - Recurring-payment prompt at the terminal confirm moment, once per
 *     session per rail.
 *
 * Boundary mock ONLY: @/lib/trpc via the shared scriptable stub;
 * sessionStorage/localStorage/crypto are the real happy-dom APIs. uxTrack
 * flushes through the stubbed memberUxEvents.track mutation (the REAL
 * wiring registered by MemberLayout's useUxTracking).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

vi.mock("@/lib/trpc", async () => await import("./helpers/trpcMock"));

import MemberAirtime from "@/pages/member/MemberAirtime";
import { flushUxQueue } from "@/lib/uxTrack";
import {
  setQuery,
  setMutation,
  getMutationCalls,
  resetTrpcMock,
} from "./helpers/trpcMock";

const MEMBER = {
  id: 9001,
  name: "Adaeze Test",
  email: "adaeze@example.com",
  role: "user",
};

const ACTIONS = [
  {
    type: "policy_renewal_due",
    priority: 100,
    explain: "Policy POL-1 renews on 2026-11-01 (within 14 days).",
    payload: { policyId: 77 },
  },
  {
    type: "failed_refund_pending",
    priority: 90,
    explain: "Payment BP-1 was captured but the provider rejected fulfillment — a manual refund is pending with operations.",
    payload: { transactionId: 11, reference: "BP-1" },
  },
  {
    // 2026-11-29 (DECON): rail re-pointed bill → momo (bill rail removed);
    // the fail-closed hide for removed rails is asserted in its own row.
    type: "recurring_bill_due",
    priority: 70,
    explain: "Your recurring wallet top-up (every ~30 days, ~₦5,000) looks due around 2026-11-05.",
    payload: { naturalKey: "nk1", rail: "momo" },
  },
  {
    type: "kyc_incomplete",
    priority: 40,
    explain: "Your identity verification is not complete — finish KYC to unlock higher limits.",
    payload: {},
  },
];

/** Events of one kind flushed to memberUxEvents.track. The CTA click also
 *  navigates (wouter), which schedules a React update that can remount the
 *  page under act() — so flush up to 3 times and collect across ALL flushes
 *  (the assertion stays exact: exactly one event of the kind). */
async function trackedEvents(kind: string) {
  let found: Array<{ flow: string; event: string; metadataJson?: Record<string, unknown> }> = [];
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await flushUxQueue();
    });
    const calls = getMutationCalls("memberUxEvents.track") as {
      events: Array<{ flow: string; event: string; metadataJson?: Record<string, unknown> }>;
    }[];
    found = calls.flatMap(c => c.events).filter(e => e.event === kind);
    if (found.length > 0) break;
  }
  return found;
}

describe("NextActionsPanel (W11-B3b)", () => {
  beforeEach(() => {
    resetTrpcMock();
    sessionStorage.clear();
    localStorage.clear();
    setQuery("auth.me", { data: MEMBER });
  });
  afterEach(() => cleanup());

  it("renders the top 3 ranked actions with explain text and per-type CTA hrefs; the 4th is hidden", () => {
    setQuery("memberInsights.nextBestActions", { data: { actions: ACTIONS } });
    render(<MemberAirtime />);

    const panel = screen.getByTestId("next-actions");
    expect(panel).toBeInTheDocument();
    // Rank order preserved (server sorts by priority desc).
    expect(screen.getByTestId("nba-policy_renewal_due")).toBeInTheDocument();
    expect(screen.getByTestId("nba-failed_refund_pending")).toBeInTheDocument();
    expect(screen.getByTestId("nba-recurring_bill_due")).toBeInTheDocument();
    // Top-3 cap: the lowest-priority action is NOT rendered.
    expect(screen.queryByTestId("nba-kyc_incomplete")).not.toBeInTheDocument();
    // Explain text rendered verbatim.
    expect(
      screen.getByText(/Policy POL-1 renews on 2026-11-01/)
    ).toBeInTheDocument();
    // CTA deep links: renewal carries the policyId to the renewals flow.
    expect(screen.getByRole("link", { name: "Review renewal" })).toHaveAttribute(
      "href",
      "/member/renewals?policyId=77"
    );
    expect(
      screen.getByRole("link", { name: "View payment issue" })
    ).toHaveAttribute("href", "/member/disputes");
    expect(screen.getByRole("link", { name: "Pay now" })).toHaveAttribute(
      "href",
      "/member/airtime"
    );
  });

  it("DECON removal contract: a recurring candidate on a removed rail (bill/airtime) is hidden fail-closed — never a dead deep link", () => {
    setQuery("memberInsights.nextBestActions", {
      data: {
        actions: [
          {
            type: "recurring_bill_due",
            priority: 70,
            explain: "Your recurring airtime payment looks due.",
            payload: { naturalKey: "nk2", rail: "airtime" },
          },
          {
            type: "recurring_bill_due",
            priority: 69,
            explain: "Your recurring bill payment looks due.",
            payload: { naturalKey: "nk3", rail: "bill" },
          },
        ],
      },
    });
    render(<MemberAirtime />);
    expect(screen.queryByRole("link", { name: "Pay now" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("nba-recurring_bill_due")).not.toBeInTheDocument();
  });

  it("CTA click tracks recommendation_accepted via uxTrack", async () => {
    setQuery("memberInsights.nextBestActions", {
      data: { actions: [ACTIONS[3]] }, // kyc_incomplete → /member/identity
    });
    render(<MemberAirtime />);
    fireEvent.click(screen.getByRole("link", { name: "Complete KYC" }));
    const accepted = await trackedEvents("recommendation_accepted");
    expect(accepted).toHaveLength(1);
    expect(accepted[0].flow).toBe("member-insights");
    expect(accepted[0].metadataJson).toEqual({ action: "kyc_incomplete" });
  });

  it("Dismiss hides the action for the session (sessionStorage) and tracks recommendation_dismissed; a fresh render stays dismissed", async () => {
    setQuery("memberInsights.nextBestActions", {
      data: { actions: [ACTIONS[3]] },
    });
    const first = render(<MemberAirtime />);
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss suggestion kyc_incomplete" })
    );
    expect(screen.queryByTestId("nba-kyc_incomplete")).not.toBeInTheDocument();
    const dismissed = await trackedEvents("recommendation_dismissed");
    expect(dismissed).toHaveLength(1);
    first.unmount();

    // Fresh mount in the SAME session → still dismissed.
    render(<MemberAirtime />);
    expect(screen.queryByTestId("next-actions")).not.toBeInTheDocument();
  });

  it("the X button is a device-local dismiss-forever (localStorage) and tracks recommendation_dismissed_forever", async () => {
    setQuery("memberInsights.nextBestActions", {
      data: { actions: [ACTIONS[3]] },
    });
    const first = render(<MemberAirtime />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Never show suggestion kyc_incomplete again",
      })
    );
    expect(screen.queryByTestId("nba-kyc_incomplete")).not.toBeInTheDocument();
    const forever = await trackedEvents("recommendation_dismissed_forever");
    expect(forever).toHaveLength(1);
    first.unmount();

    // Even with the SESSION store cleared, the forever flag holds.
    sessionStorage.clear();
    render(<MemberAirtime />);
    expect(screen.queryByTestId("next-actions")).not.toBeInTheDocument();
  });

  it("a scrambled server array still renders in documented priority order (W13-B defensive sort)", () => {
    // verify-w11b3b Finding 2: the panel must not trust server array order.
    setQuery("memberInsights.nextBestActions", {
      data: { actions: [ACTIONS[3], ACTIONS[2], ACTIONS[1], ACTIONS[0]] },
    });
    render(<MemberAirtime />);

    const order = screen
      .getAllByRole("listitem")
      .map(li => li.getAttribute("data-testid"));
    expect(order).toEqual([
      "nba-policy_renewal_due",
      "nba-failed_refund_pending",
      "nba-recurring_bill_due",
    ]);
    // Top-3 cap applies AFTER the sort: kyc (40) stays hidden.
    expect(screen.queryByTestId("nba-kyc_incomplete")).not.toBeInTheDocument();
  });

  it("an UNKNOWN future action type is hidden fail-closed — no crash, the routable actions still render (W13-B)", () => {
    setQuery("memberInsights.nextBestActions", {
      data: {
        actions: [
          {
            type: "some_future_action_type", // not in the known union
            priority: 500, // even outranking everything
            explain: "A suggestion this client cannot route.",
            payload: {},
          },
          ACTIONS[0], // policy_renewal_due
        ],
      },
    });
    render(<MemberAirtime />);

    const panel = screen.getByTestId("next-actions");
    expect(panel).toBeInTheDocument();
    // The unroutable suggestion is hidden — not dead-clickable.
    expect(
      screen.queryByText("A suggestion this client cannot route.")
    ).not.toBeInTheDocument();
    // The known action renders normally.
    expect(screen.getByTestId("nba-policy_renewal_due")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review renewal" })).toHaveAttribute(
      "href",
      "/member/renewals?policyId=77"
    );
  });

  it("empty actions hide the panel entirely; an error degrades silently", () => {
    setQuery("memberInsights.nextBestActions", { data: { actions: [] } });
    const { unmount } = render(<MemberAirtime />);
    expect(screen.queryByTestId("next-actions")).not.toBeInTheDocument();
    unmount();

    resetTrpcMock();
    setQuery("auth.me", { data: MEMBER });
    setQuery("memberInsights.nextBestActions", {
      isError: true,
      error: { message: "DB unavailable" },
    });
    render(<MemberAirtime />);
    expect(screen.queryByTestId("next-actions")).not.toBeInTheDocument();
    // The page itself still renders (suggestions never block the portal).
    // (2026-11-29 DECON: host page re-pointed MemberBills → MemberAirtime;
    // its primary action is the momo "Cash in" button.)
    expect(screen.getByRole("button", { name: "Cash in" })).toBeInTheDocument();
  });
});

// 2026-11-29 (DECON): the two "Anomaly soft-confirm gate" describes
// (MemberBills Pay + MemberAirtime Buy) were deleted with the bill/airtime
// verticals — the client anomaly gate (useAmountAnomalyGate /
// useRecurringPrompt in insightsGuards.tsx) was wired only into those two
// removed forms, and insightsGuards.tsx was deleted in the same wave. The
// server-side memberInsights.amountAnomalyCheck proc is retained (KEEP
// router); wiring a gate into the surviving momo cash-in form is tracked
// as T-DECON (see decon-report.md).
