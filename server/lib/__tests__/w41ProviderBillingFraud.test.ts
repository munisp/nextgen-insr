/**
 * 2026-12-04 (W41): provider billing fraud — pure unit tests.
 *
 * Only the pure signal logic is exercised here (no DB in unit-test env);
 * the DB wrapper is a thin gather-persist shell over assessBillingSignals.
 * These pin the money-path contracts: duplicate detection windows,
 * unbundling groups, over-tariff tolerance, preauth mismatch, and the
 * no-false-positive rules (different member/service/date must stay clean).
 */

import { describe, expect, it } from "vitest";

import {
  assessBillingSignals,
  BUNDLE_GROUPS,
  DUPLICATE_WINDOW_DAYS,
  OVER_TARIFF_TOLERANCE,
  type ClaimBillingInput,
  type PriorClaimRow,
} from "../providerBillingFraud";

const NOW = new Date("2026-12-04T12:00:00Z");

function claim(p: Partial<ClaimBillingInput> = {}): ClaimBillingInput {
  return {
    claimId: 100,
    providerCode: "HOSP-A",
    serviceCode: "LAB-FBC",
    memberRef: "M-1",
    preAuthRef: null,
    claimedAmountKobo: 500_000,
    incidentDate: new Date("2026-12-04T09:00:00Z"),
    ...p,
  };
}

function prior(p: Partial<PriorClaimRow> = {}): PriorClaimRow {
  return {
    claimId: 50,
    serviceCode: "LAB-FBC",
    memberRef: "M-1",
    claimedAmountKobo: 500_000,
    incidentDate: new Date("2026-12-01T09:00:00Z"),
    ...p,
  };
}

function run(c: ClaimBillingInput, priors: PriorClaimRow[] = [], extra: Parameters<typeof assessBillingSignals>[0] extends infer T ? Partial<Omit<T, "claim" | "priorClaims">> : never = {}) {
  return assessBillingSignals({
    claim: c,
    priorClaims: priors,
    sameDayProviderClaimCount: 1,
    tariffPriceKobo: null,
    preauth: null,
    now: NOW,
    ...extra,
  });
}

describe("duplicate_service", () => {
  it("flags same member + same service within the window (HIGH)", () => {
    const out = run(claim(), [prior()]);
    expect(out).toHaveLength(1);
    expect(out[0].alertType).toBe("duplicate_service");
    expect(out[0].severity).toBe("high");
  });

  it("does NOT flag a different member (no cross-member bleed)", () => {
    expect(run(claim(), [prior({ memberRef: "M-2" })])).toHaveLength(0);
  });

  it("does NOT flag a different service code", () => {
    expect(run(claim(), [prior({ serviceCode: "CONSULT-GEN" })])).toHaveLength(0);
  });

  it("does NOT flag outside the duplicate window", () => {
    const old = new Date(NOW.getTime() - (DUPLICATE_WINDOW_DAYS + 5) * 86_400_000);
    expect(run(claim(), [prior({ incidentDate: old })])).toHaveLength(0);
  });

  it("never flags the claim against itself", () => {
    expect(run(claim(), [prior({ claimId: 100 })])).toHaveLength(0);
  });
});

describe("unbundling", () => {
  it("flags bundle-group siblings on the same incident date (MEDIUM)", () => {
    const out = run(claim({ serviceCode: "LAB-FBC" }), [
      prior({ claimId: 51, serviceCode: "LAB-FBC-HB", incidentDate: new Date("2026-12-04T08:00:00Z") }),
    ]);
    const sig = out.find((s) => s.alertType === "unbundling");
    expect(sig).toBeDefined();
    expect(sig!.severity).toBe("medium");
  });

  it("does NOT flag bundle siblings on a different date", () => {
    const out = run(claim({ serviceCode: "LAB-FBC" }), [
      prior({ claimId: 51, serviceCode: "LAB-FBC-HB", incidentDate: new Date("2026-12-02T08:00:00Z") }),
    ]);
    expect(out.find((s) => s.alertType === "unbundling")).toBeUndefined();
  });

  it("does NOT flag services outside any bundle group", () => {
    const out = run(claim({ serviceCode: "XRAY-CHEST" }), [
      prior({ claimId: 51, serviceCode: "PHYSIO", incidentDate: claim().incidentDate }),
    ]);
    expect(out.find((s) => s.alertType === "unbundling")).toBeUndefined();
  });

  it("bundle groups are a non-empty curated constant (dated provenance)", () => {
    expect(BUNDLE_GROUPS.length).toBeGreaterThan(0);
    for (const g of BUNDLE_GROUPS) expect(g.length).toBeGreaterThan(1);
  });
});

describe("price_over_tariff", () => {
  it("flags claimed above tariff × (1 + tolerance) (HIGH)", () => {
    const tariff = 400_000;
    const out = run(claim({ claimedAmountKobo: Math.round(tariff * (1 + OVER_TARIFF_TOLERANCE)) + 1 }), [], { tariffPriceKobo: tariff });
    expect(out).toHaveLength(1);
    expect(out[0].alertType).toBe("price_over_tariff");
    expect(out[0].severity).toBe("high");
  });

  it("does NOT flag claimed exactly at the tolerance boundary", () => {
    const tariff = 400_000;
    const out = run(claim({ claimedAmountKobo: Math.round(tariff * (1 + OVER_TARIFF_TOLERANCE)) }), [], { tariffPriceKobo: tariff });
    expect(out).toHaveLength(0);
  });

  it("no tariff row = no over-tariff signal (absence is not evidence)", () => {
    // Below the high-value preauth threshold so no_preauth_high_value stays
    // out of this assertion's scope.
    expect(run(claim({ claimedAmountKobo: 9_000_000 }))).toHaveLength(0);
  });
});

describe("preauth_mismatch", () => {
  const preauth = { preAuthRef: "preauth-1", serviceCode: "LAB-FBC", quotedPriceKobo: 500_000 };

  it("flags claimed above the quoted preauth price (HIGH)", () => {
    const out = run(claim({ preAuthRef: "preauth-1", claimedAmountKobo: 600_000 }), [], { preauth });
    const sig = out.find((s) => s.alertType === "preauth_mismatch");
    expect(sig).toBeDefined();
    expect(sig!.severity).toBe("high");
    expect(sig!.detail.priceMismatch).toBe(true);
  });

  it("flags a service code different from the preauth (HIGH)", () => {
    const out = run(claim({ preAuthRef: "preauth-1", serviceCode: "LAB-MP" }), [], { preauth });
    const sig = out.find((s) => s.alertType === "preauth_mismatch");
    expect(sig).toBeDefined();
    expect(sig!.detail.serviceMismatch).toBe(true);
  });

  it("clean preauth match produces no signal", () => {
    const out = run(claim({ preAuthRef: "preauth-1" }), [], { preauth });
    expect(out.find((s) => s.alertType === "preauth_mismatch")).toBeUndefined();
  });
});

describe("no_preauth_high_value and provider_velocity", () => {
  it("flags high-value claim with no preauth (MEDIUM, not blocking)", () => {
    const out = run(claim({ claimedAmountKobo: 10_000_000 }));
    const sig = out.find((s) => s.alertType === "no_preauth_high_value");
    expect(sig).toBeDefined();
    expect(sig!.severity).toBe("medium");
  });

  it("does NOT flag high-value claim WITH a preauth", () => {
    const out = run(claim({ claimedAmountKobo: 10_000_000, preAuthRef: "preauth-1" }), [],
      { preauth: { preAuthRef: "preauth-1", serviceCode: "LAB-FBC", quotedPriceKobo: 10_000_000 } });
    expect(out.find((s) => s.alertType === "no_preauth_high_value")).toBeUndefined();
  });

  it("flags provider same-day velocity burst (MEDIUM)", () => {
    const out = run(claim(), [], { sameDayProviderClaimCount: 41 });
    expect(out.find((s) => s.alertType === "provider_velocity")?.severity).toBe("medium");
  });
});
