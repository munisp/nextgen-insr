/**
 * 2026-12-04 (W40): cyber surface-scan verification — pure unit tests.
 *
 * The scanner's network I/O (TLS/HTTPS/DNS/crt.sh) is NOT exercised here
 * (no network in unit-test env); these tests pin the pure contracts that
 * guard money: scoring math, contradiction detection between self-reported
 * questionnaire answers and measured checks, and the fail-loud rule that
 * error checks contribute zero points but are never silently dropped.
 */

import { describe, expect, it } from "vitest";

import {
  computeSurfaceScore,
  detectContradictions,
  CYBER_SCANNER_VERSION,
  type SurfaceCheck,
} from "../cyberSurfaceScan";

function chk(partial: Partial<SurfaceCheck> & { check: string }): SurfaceCheck {
  return { status: "pass", points: 0, maxPoints: 10, detail: "", ...partial };
}

describe("computeSurfaceScore", () => {
  it("sums earned points and rounds to 2dp", () => {
    const score = computeSurfaceScore([
      chk({ check: "tls_protocol", points: 30, maxPoints: 30 }),
      chk({ check: "hdr_hsts", points: 15, maxPoints: 15 }),
      chk({ check: "dns_dmarc", points: 0, maxPoints: 15, status: "fail" }),
    ]);
    expect(score).toBe(45);
  });

  it("error checks contribute zero but remain in the array (fail-loud, not silent)", () => {
    const checks = [
      chk({ check: "tls_protocol", status: "error", points: 0, maxPoints: 30, detail: "boom" }),
      chk({ check: "dns_spf", points: 10, maxPoints: 10 }),
    ];
    expect(computeSurfaceScore(checks)).toBe(10);
    expect(checks.find((c) => c.check === "tls_protocol")?.status).toBe("error");
  });

  it("empty check set scores zero", () => {
    expect(computeSurfaceScore([])).toBe(0);
  });
});

describe("detectContradictions", () => {
  it("flags HIGH when dt_trans claims full TLS but the TLS check failed", () => {
    const out = detectContradictions(
      { dt_trans: 2 },
      [chk({ check: "tls_protocol", status: "fail", maxPoints: 30, detail: "negotiated TLSv1.0" })]
    );
    expect(out).toHaveLength(1);
    expect(out[0].questionId).toBe("dt_trans");
    expect(out[0].severity).toBe("high");
  });

  it("flags HIGH when dt_trans claims full TLS but the TLS check errored (unmeasured claim)", () => {
    const out = detectContradictions(
      { dt_trans: 3 },
      [chk({ check: "tls_protocol", status: "error", detail: "timeout" })]
    );
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe("high");
  });

  it("flags MEDIUM when TLS passes but the certificate is failing/expiring", () => {
    const out = detectContradictions(
      { dt_trans: 2 },
      [
        chk({ check: "tls_protocol", status: "pass", detail: "negotiated TLSv1.3" }),
        chk({ check: "tls_cert", status: "fail", detail: "expires in 3d" }),
      ]
    );
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe("medium");
  });

  it("no contradiction when the claim matches measurement", () => {
    const out = detectContradictions(
      { dt_trans: 2 },
      [
        chk({ check: "tls_protocol", status: "pass" }),
        chk({ check: "tls_cert", status: "pass" }),
      ]
    );
    expect(out).toHaveLength(0);
  });

  it("no contradiction for low claims even when TLS fails (applicant did not overstate)", () => {
    const out = detectContradictions(
      { dt_trans: 1 },
      [chk({ check: "tls_protocol", status: "fail" })]
    );
    expect(out).toHaveLength(0);
  });

  it("never invents contradictions for questions with no measurable counterpart", () => {
    const out = detectContradictions(
      { ia_mfa: 3, ep_edr: 3, gov_train: 3, hist_incidents: 0 },
      [chk({ check: "tls_protocol", status: "pass" })]
    );
    expect(out).toHaveLength(0);
  });
});

describe("scanner version", () => {
  it("is a dated, non-empty constant (audit trail)", () => {
    expect(CYBER_SCANNER_VERSION).toMatch(/^2026-12-04-w40-v1$/);
  });
});
