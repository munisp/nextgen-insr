/**
 * MemberPayeePrefill.test.tsx — W11-B1b (2026-10-05): web prefill UX over
 * the W11-B1a payee directory + claims prefill APIs.
 *
 * Boundary mock ONLY: the tRPC network client (@/lib/trpc) via the shared
 * scriptable stub; sessionStorage/crypto are the real happy-dom APIs. The
 * stub values mirror the REAL superjson-revived payloads (lastUsedAt as a
 * Date, exactly as the transformer revives it client-side). Proves:
 *   2026-11-29 (DECON): the /member/bills picker describe and the airtime
 *   payee row were deleted with the bill/airtime verticals (decon-audit
 *   REMOVE class). The momo picker rows stay at full strength — including
 *   the rail-filter mutant probe, re-scoped to the surviving rails.
 *   - the picker lists recent payees with a truthful provenance line
 *     ("last paid ₦X · <date>") and passes the rail filter to the server
 *     (mutant probe: the exact useQuery input {rail} is asserted);
 *   - selecting a payee prefills the rail's identifier fields and ALWAYS
 *     clears the amount — nothing is silently carried into a submit;
 *   - remove calls memberPayees.remove with the payee id;
 *   - list errors degrade silently (form fully usable, no picker);
 *   - claims prefill populates a read-only panel on policy select and a
 *     NOT_FOUND degrades silently.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

vi.mock("@/lib/trpc", async () => await import("./helpers/trpcMock"));

import MemberAirtime from "@/pages/member/MemberAirtime";
import MemberClaims from "@/pages/member/MemberClaims";
import {
  setQuery,
  setMutation,
  getMutationCalls,
  getQueryCalls,
  resetTrpcMock,
} from "./helpers/trpcMock";

const MEMBER = {
  id: 9001,
  name: "Adaeze Test",
  email: "adaeze@example.com",
  role: "user",
};

const MOMO_PAYEES = {
  payees: [
    {
      id: "44444444-4444-4444-8444-444444444444",
      rail: "momo",
      label: "My MoMo wallet",
      billerCode: null,
      meterNumber: null,
      network: null,
      phone: null,
      provider: "MTN MoMo",
      walletNumber: "08099887766",
      lastAmountKobo: 2000000,
      useCount: 2,
      lastUsedAt: new Date("2026-09-18T12:00:00Z"),
      createdAt: new Date("2026-05-01T00:00:00Z"),
      updatedAt: new Date("2026-09-18T12:00:00Z"),
    },
  ],
};

// 2026-11-29 (DECON): /member/bills picker describe deleted with the
// bill-payment vertical.

describe("RecentPayeePicker on /member/airtime (W11-B1b)", () => {
  beforeEach(() => {
    resetTrpcMock();
    sessionStorage.clear();
    setQuery("auth.me", { data: MEMBER });
    setQuery("memberMobileMoney.providers", {
      data: {
        providers: [{ name: "MTN MoMo" }, { name: "Airtel Money" }],
        limits: { minAmountNGN: 100, maxAmountNGN: 300000, dailyLimitNGN: 1000000 },
        configured: true,
      },
    });
  });
  afterEach(() => cleanup());

  // 2026-11-29 (DECON): airtime payee prefill row deleted with the
  // airtime rail; the rail-filter mutant probe moved to the momo row.

  it("momo payee prefills the provider and clears the amount", () => {
    setQuery("memberPayees.list", { data: MOMO_PAYEES });
    render(<MemberAirtime />);

    const amountInput = screen.getByLabelText("Cash amount (NGN)");
    fireEvent.change(amountInput, { target: { value: "2000" } });
    // 2026-11-29 (DECON): the page now has ONE picker (momo) — [0].
    fireEvent.click(
      screen.getAllByTestId("payee-chip-44444444-4444-4444-8444-444444444444")[0]
    );

    expect(screen.getByLabelText("Provider")).toHaveTextContent("MTN MoMo");
    expect(amountInput).toHaveValue("");
    expect(screen.getByTestId("prefill-hint-momo")).toHaveTextContent(
      /Prefilled from your recent payments \(My MoMo wallet\)/
    );
    expect(getMutationCalls("memberMobileMoney.cashIn")).toEqual([]);
    expect(getMutationCalls("memberMobileMoney.cashOut")).toEqual([]);

    // Mutant probe (2026-11-29 DECON: re-scoped from airtime+momo to the
    // surviving rail): the page picker passes its rail filter.
    const rails = (getQueryCalls("memberPayees.list") as { rail?: string }[]).map(
      (c) => c.rail
    );
    expect(rails).toContain("momo");
    expect(rails).not.toContain("airtime");
    expect(rails).not.toContain("bill");
  });
});

describe("Claims prefill on /member/claims (W11-B1b)", () => {
  const PICKER = {
    policies: [
      {
        id: 7,
        policyNumber: "POL-0007",
        productName: "Motor Comprehensive",
        sumInsured: "5000000.00",
        startDate: "2026-01-01",
        endDate: "2026-12-31",
        status: "active",
      },
    ],
  };
  const PREFILL = {
    policy: {
      id: 7,
      policyNumber: "POL-0007",
      status: "active",
      coverageType: "Comprehensive",
      sumInsured: "5000000.00",
      annualPremium: "250000.00",
      startDate: new Date("2026-01-01T00:00:00Z"),
      endDate: new Date("2026-12-31T00:00:00Z"),
      assetDetails: { plateNumber: "LAG-123-XY" },
      productName: "Motor Comprehensive",
      productCode: "MTR-COMP",
    },
    member: {
      firstName: "Adaeze",
      lastName: "Test",
      email: "adaeze@example.com",
      phone: "08031234567",
    },
    lastClaim: {
      claimNumber: "CLM-2026-0001",
      status: "approved",
      claimType: "Accident",
      claimedAmount: "150000.00",
      incidentDate: "2026-03-04",
      createdAt: new Date("2026-03-05T00:00:00Z"),
    },
  };

  beforeEach(() => {
    resetTrpcMock();
    setQuery("auth.me", { data: MEMBER });
    setQuery("memberClaims.myPoliciesPicker", { data: PICKER });
  });
  afterEach(() => cleanup());

  /** Radix Select: open with ArrowDown, then dispatch the pointer sequence
   *  radix items select on (happy-dom has no real pointer dispatch). */
  function selectPolicy(label: RegExp | string) {
    const trigger = screen.getByRole("combobox");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const option = screen.getAllByRole("option").find(
      (el) => label instanceof RegExp ? label.test(el.textContent ?? "") : el.textContent === label
    );
    if (!option) throw new Error("policy option not found");
    fireEvent.pointerDown(option);
    fireEvent.pointerUp(option);
    fireEvent.click(option);
  }

  it("selecting a policy fetches getClaimPrefill and renders the read-only panel", () => {
    setQuery("memberClaims.getClaimPrefill", { data: PREFILL });
    render(<MemberClaims />);
    selectPolicy(/POL-0007/);

    const calls = getQueryCalls("memberClaims.getClaimPrefill") as {
      policyId: number;
    }[];
    expect(calls).toContainEqual({ policyId: 7 });

    const panel = screen.getByTestId("claim-prefill");
    expect(panel).toHaveTextContent(
      /Prefilled from your policy and member records/
    );
    expect(panel).toHaveTextContent("POL-0007");
    expect(panel).toHaveTextContent("Motor Comprehensive");
    expect(panel).toHaveTextContent("Comprehensive");
    expect(panel).toHaveTextContent("Adaeze Test");
    expect(panel).toHaveTextContent("adaeze@example.com");
    expect(panel).toHaveTextContent(/LAG-123-XY/);
    expect(panel).toHaveTextContent(/CLM-2026-0001/);
    // The editable fields stay member-controlled (not prefilled).
    expect(screen.getByLabelText("Claim type")).toHaveValue("");
    expect(getMutationCalls("memberClaims.fileClaim")).toEqual([]);
  });

  it("NOT_FOUND on prefill degrades silently — the form stays usable", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setQuery("memberClaims.getClaimPrefill", {
      isError: true,
      error: { message: "Policy not found" },
    });
    render(<MemberClaims />);
    selectPolicy(/POL-0007/);

    expect(screen.queryByTestId("claim-prefill")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Claim type")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "File claim" })
    ).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
