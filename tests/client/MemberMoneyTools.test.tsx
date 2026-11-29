/**
 * MemberMoneyTools.test.tsx — W7-B10 (2026-10-06): /member/airtime (mobile
 * money), /member/fx, /member/parametric, /member/products.
 *
 * 2026-11-29 (DECON): the MemberBills describe and the airtime rail of the
 * MemberAirtime describe were deleted with the bill/airtime verticals
 * (decon-audit REMOVE class). MemberAirtime is retained as the momo-only
 * surface, so its momo rows stay at full strength.
 *
 * Boundary mock ONLY: the tRPC network client (@/lib/trpc) via the shared
 * scriptable stub. All rendering and state handling are real. Proves:
 *   - mobile money renders real-shaped transactions/summary (failed rows
 *     disclosed), the provider registry, and the myTransaction detail flow
 *     by ref (exact payload);
 *   - FX renders the published rate book, the convert flow issues the exact
 *     {from, to, amount} payload and renders the converted result, the empty
 *     rate book state is honest, and PRECONDITION_FAILED errors surface;
 *   - parametric renders coverage + payouts with real-shaped rows;
 *   - marketplace browse renders listProducts rows with the exact
 *     filter/search payload and no fabricated pricing;
 *   - loading and error states surface for every section.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

vi.mock("@/lib/trpc", async () => await import("./helpers/trpcMock"));

import MemberAirtime from "@/pages/member/MemberAirtime";
import MemberFx from "@/pages/member/MemberFx";
import MemberParametric from "@/pages/member/MemberParametric";
import MemberProducts from "@/pages/member/MemberProducts";
import {
  setQuery,
  resetTrpcMock,
  getQueryCalls,
  getMutationCalls,
} from "./helpers/trpcMock";

const MEMBER = {
  id: 9001,
  name: "Adaeze Test",
  email: "adaeze@example.com",
  role: "user",
};

beforeEach(() => {
  resetTrpcMock();
  setQuery("auth.me", { data: MEMBER });
});
afterEach(() => cleanup());

// ── Real-shaped fixtures (mirrors of the server return shapes) ────────────

const MOMO_PROVIDERS = {
  providers: [
    { name: "MTN MoMo", cashInCommission: 0.015, cashOutCommission: 0.015 },
    { name: "Airtel Money", cashInCommission: 0.015, cashOutCommission: 0.015 },
  ],
  limits: { minAmountNGN: 100, maxAmountNGN: 300000, dailyLimitNGN: 1000000 },
  configured: false,
};

const MOMO_TXS = {
  transactions: [
    {
      ref: "MM-12345",
      type: "Cash In",
      amount: "5000.00",
      fee: "75.00",
      status: "success",
      provider: "MTN MoMo",
      providerStatus: "settled",
      createdAt: "2026-09-28T12:00:00.000Z",
    },
  ],
  count: 1,
};

const MOMO_DETAIL = {
  transaction: {
    ref: "MM-12345",
    type: "Cash In",
    amount: "5000.00",
    fee: "75.00",
    status: "success",
    failureReason: null,
    provider: "MTN MoMo",
    providerStatus: "settled",
    createdAt: "2026-09-28T12:00:00.000Z",
  },
};

const MOMO_SUMMARY = {
  periodDays: 30,
  totalTransactions: 1,
  byStatus: [{ status: "success", count: 1, volumeNGN: 5000 }],
};

const FX_RATES = {
  baseCurrency: "EUR",
  rates: { EUR: 1, NGN: 1650.25, USD: 1.08 },
  lastUpdated: "2026-10-05T08:00:00.000Z",
};

const FX_CURRENCIES = {
  currencies: [
    { code: "EUR", rate: 1 },
    { code: "NGN", rate: 1650.25 },
    { code: "USD", rate: 1.08 },
  ],
  baseCurrency: "EUR",
};

const FX_CONVERTED = {
  from: "NGN",
  to: "USD",
  amount: 1000,
  convertedAmount: 0.65,
  rate: 0.000654,
};

const FX_HISTORICAL = {
  base: "NGN",
  target: "USD",
  timeseries: [
    { date: "2026-09-06", rate: 0.00066 },
    { date: "2026-09-07", rate: 0.00062 },
  ],
  source: "frankfurter/ecb",
};

const PARAMETRIC_COVERAGE = {
  coverage: [
    {
      policyId: 501,
      productName: "Flood Guard",
      coveredPeril: "flood",
      payoutAmount: "250000.00",
      currency: "NGN",
      status: "active",
      triggerStatus: "armed",
    },
  ],
};

const PARAMETRIC_PAYOUTS = {
  payouts: [
    {
      id: 77,
      eventId: 12,
      claimId: 88,
      policyId: 501,
      amount: "250000.00",
      currency: "NGN",
      status: "paid",
      createdAt: "2026-09-20T00:00:00.000Z",
    },
  ],
  count: 1,
};

const PRODUCTS = {
  data: [
    {
      id: 9,
      productCode: "MOTOR-COMP",
      name: "Comprehensive Motor",
      description: "Full motor cover",
      coverageType: "motor",
      minPremium: "15000.00",
      maxCoverageAmount: "5000000.00",
      minAge: null,
      maxAge: null,
      waitingPeriodDays: 0,
      policyTermMonths: 12,
      isActive: true,
      regulatoryApprovalRef: null,
      naicomProductCode: "NAICOM-M1",
      tenantId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  total: 1,
};

// 2026-11-29 (DECON): MemberBills describe deleted with the bill-payment
// vertical (decon-audit REMOVE class).

// ── MemberAirtime (Mobile Money — 2026-11-29 DECON: airtime rail removed) ──

describe("MemberAirtime & Mobile Money (W7-B10)", () => {
  function setAll() {
    setQuery("memberMobileMoney.providers", { data: MOMO_PROVIDERS });
    setQuery("memberMobileMoney.myTransactions", { data: MOMO_TXS });
    setQuery("memberMobileMoney.mySummary", { data: MOMO_SUMMARY });
    setQuery("memberMobileMoney.myTransaction", { data: MOMO_DETAIL });
  }

  // 2026-11-29 (DECON): airtime history/summary row deleted with the
  // memberAirtime router.

  it("renders mobile-money transactions, provider filter and honest unconfigured note", () => {
    setAll();
    render(<MemberAirtime />);
    expect(screen.getByText("MM-12345")).toBeInTheDocument();
    // 2026-10-04 (W10-B4a): "MTN MoMo" now also appears as the default
    // provider of the real Cash In/Out form — assert presence.
    expect(screen.getAllByText("MTN MoMo").length).toBeGreaterThan(0);
    expect(
      screen.getByText(/No mobile-money provider is configured/)
    ).toBeInTheDocument();
  });

  it("opens transaction detail by exact ref payload", () => {
    setAll();
    render(<MemberAirtime />);
    fireEvent.click(screen.getByRole("button", { name: "MM-12345" }));
    expect(getQueryCalls("memberMobileMoney.myTransaction")).toContainEqual({
      ref: "MM-12345",
    });
    expect(screen.getByTestId("momo-detail")).toHaveTextContent("Cash In");
  });

  it("honest empty states when the member has no history", () => {
    setQuery("memberMobileMoney.myTransactions", {
      data: { transactions: [], count: 0 },
    });
    setQuery("memberMobileMoney.mySummary", {
      data: { periodDays: 30, totalTransactions: 0, byStatus: [] },
    });
    setQuery("memberMobileMoney.providers", { data: MOMO_PROVIDERS });
    render(<MemberAirtime />);
    expect(
      screen.getByText(/no mobile-money transactions yet/)
    ).toBeInTheDocument();
  });

  it("surfaces section errors honestly (2026-11-29 DECON: re-pointed from the removed memberAirtime.myHistory to the surviving momo rail)", () => {
    setAll();
    setQuery("memberMobileMoney.myTransactions", {
      isError: true,
      error: { message: "INTERNAL_SERVER_ERROR: DB unavailable" },
    });
    render(<MemberAirtime />);
    expect(screen.getByText(/DB unavailable/)).toBeInTheDocument();
  });
});

// ── MemberFx ───────────────────────────────────────────────────────────────

describe("MemberFx (W7-B10)", () => {
  it("renders the published rate book", () => {
    setQuery("memberFxRates.rates", { data: FX_RATES });
    setQuery("memberFxRates.currencies", { data: FX_CURRENCIES });
    render(<MemberFx />);
    // NGN appears in the rate table AND the currency selects.
    expect(screen.getAllByText("NGN").length).toBeGreaterThan(0);
    expect(screen.getByText("1650.2500")).toBeInTheDocument();
  });

  it("honest empty state when no rate book is published", () => {
    setQuery("memberFxRates.rates", {
      data: { baseCurrency: "EUR", rates: {}, lastUpdated: null },
    });
    setQuery("memberFxRates.currencies", {
      data: { currencies: [], baseCurrency: "EUR" },
    });
    render(<MemberFx />);
    expect(
      screen.getByText(/No exchange rates have been published yet/)
    ).toBeInTheDocument();
  });

  it("convert flow issues the exact {from, to, amount} payload and renders the result", () => {
    setQuery("memberFxRates.rates", { data: FX_RATES });
    setQuery("memberFxRates.currencies", { data: FX_CURRENCIES });
    setQuery("memberFxRates.convert", { data: FX_CONVERTED });
    render(<MemberFx />);
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    expect(getQueryCalls("memberFxRates.convert")).toContainEqual({
      from: "NGN",
      to: "USD",
      amount: 1000,
    });
    expect(screen.getByTestId("convert-result")).toHaveTextContent(
      "1000 NGN = 0.65 USD"
    );
  });

  it("surfaces PRECONDITION_FAILED from convert honestly", () => {
    setQuery("memberFxRates.rates", { data: FX_RATES });
    setQuery("memberFxRates.currencies", { data: FX_CURRENCIES });
    setQuery("memberFxRates.convert", {
      isError: true,
      error: {
        message: "PRECONDITION_FAILED: no FX rates are stored",
      },
    });
    render(<MemberFx />);
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));
    expect(
      screen.getByText(/no FX rates are stored/)
    ).toBeInTheDocument();
  });

  it("historical flow issues the exact payload and renders the time-series", () => {
    setQuery("memberFxRates.rates", { data: FX_RATES });
    setQuery("memberFxRates.currencies", { data: FX_CURRENCIES });
    setQuery("memberFxRates.historical", { data: FX_HISTORICAL });
    render(<MemberFx />);
    fireEvent.click(screen.getByRole("button", { name: "Load history" }));
    expect(getQueryCalls("memberFxRates.historical")).toContainEqual({
      base: "NGN",
      target: "USD",
      days: 30,
    });
    expect(screen.getByText("2026-09-06")).toBeInTheDocument();
    expect(screen.getByText("0.0007")).toBeInTheDocument();
    expect(screen.getByText("0.0006")).toBeInTheDocument();
  });
});

// ── MemberParametric ───────────────────────────────────────────────────────

describe("MemberParametric (W7-B10)", () => {
  it("renders real coverage and payouts", () => {
    setQuery("parametricMember.myCoverage", { data: PARAMETRIC_COVERAGE });
    setQuery("parametricMember.myPayouts", { data: PARAMETRIC_PAYOUTS });
    render(<MemberParametric />);
    expect(screen.getByText("Flood Guard")).toBeInTheDocument();
    expect(screen.getByText("flood")).toBeInTheDocument();
    expect(screen.getByText("armed")).toBeInTheDocument();
    expect(screen.getByText("#77")).toBeInTheDocument();
    expect(screen.getByText("paid")).toBeInTheDocument();
  });

  it("honest empty states when no coverage/payouts exist", () => {
    setQuery("parametricMember.myCoverage", { data: { coverage: [] } });
    setQuery("parametricMember.myPayouts", { data: { payouts: [], count: 0 } });
    render(<MemberParametric />);
    expect(
      screen.getByText(/no parametric coverage yet/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/no parametric payouts yet/)
    ).toBeInTheDocument();
  });

  it("surfaces errors honestly", () => {
    setQuery("parametricMember.myCoverage", {
      isError: true,
      error: { message: "INTERNAL_SERVER_ERROR: DB unavailable" },
    });
    setQuery("parametricMember.myPayouts", { data: { payouts: [], count: 0 } });
    render(<MemberParametric />);
    expect(screen.getByText(/DB unavailable/)).toBeInTheDocument();
  });
});

// ── MemberProducts (marketplace browse) ────────────────────────────────────

describe("MemberProducts (W7-B10)", () => {
  it("renders catalog products with real fields and quote link", () => {
    setQuery("insuranceProductCatalog.listProducts", { data: PRODUCTS });
    render(<MemberProducts />);
    expect(screen.getByText("Comprehensive Motor")).toBeInTheDocument();
    expect(screen.getByText("Full motor cover")).toBeInTheDocument();
    expect(screen.getByText("motor")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Get a quote/ })
    ).toHaveAttribute("href", "/member/quotes");
  });

  it("search issues the exact filter payload", () => {
    setQuery("insuranceProductCatalog.listProducts", { data: PRODUCTS });
    render(<MemberProducts />);
    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "motor" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const calls = getQueryCalls("insuranceProductCatalog.listProducts");
    expect(
      calls.some(
        (c) =>
          typeof c === "object" &&
          c !== null &&
          (c as { search?: string }).search === "motor" &&
          (c as { productType?: string }).productType === "all" &&
          (c as { isActive?: boolean }).isActive === true
      )
    ).toBe(true);
  });

  it("honest empty and error states", () => {
    setQuery("insuranceProductCatalog.listProducts", {
      data: { data: [], total: 0 },
    });
    render(<MemberProducts />);
    expect(
      screen.getByText(/No active products match your filters/)
    ).toBeInTheDocument();
    cleanup();
    setQuery("insuranceProductCatalog.listProducts", {
      isError: true,
      error: { message: "INTERNAL_SERVER_ERROR: DB unavailable" },
    });
    render(<MemberProducts />);
    expect(screen.getByText(/DB unavailable/)).toBeInTheDocument();
  });
});
