/**
 * w35TrustContract.test.ts — 2026-12-04 (W35): unit coverage for the
 * trust-contract primitives (no DB required).
 */
import { describe, expect, it } from "vitest";

import { workingDaysLate, SLA_PENALTY_PER_WORKING_DAY_KOBO } from "../claimSlaPenalty";
import { signCertificateToken, verifyCertificateToken } from "../certificateQr";

describe("workingDaysLate", () => {
  it("counts zero when now is before the deadline", () => {
    const deadline = new Date("2026-12-04T00:00:00Z");
    expect(workingDaysLate(deadline, new Date("2026-12-03T12:00:00Z"))).toBe(0);
  });

  it("skips weekends (Fri deadline → Mon = 1 working day)", () => {
    const friday = new Date("2026-12-04T00:00:00Z"); // 2026-12-04 is a Friday
    expect(workingDaysLate(friday, new Date("2026-12-07T09:00:00Z"))).toBe(1); // Mon
    expect(workingDaysLate(friday, new Date("2026-12-08T09:00:00Z"))).toBe(2); // Tue
  });

  it("penalty arithmetic is ₦5,000 per working day", () => {
    expect(SLA_PENALTY_PER_WORKING_DAY_KOBO).toBe(500_000n);
  });
});

describe("certificateQr", () => {
  it("round-trips a signed token", () => {
    const token = signCertificateToken(42, "POL-2026-000042", new Date("2026-12-04T10:00:00Z"));
    const parts = verifyCertificateToken(token);
    expect(parts).not.toBeNull();
    expect(parts?.policyId).toBe(42);
    expect(parts?.policyNumber).toBe("POL-2026-000042");
  });

  it("rejects a tampered token", () => {
    const token = signCertificateToken(42, "POL-2026-000042", new Date());
    const tampered = token.slice(0, -2) + "xx";
    expect(verifyCertificateToken(tampered)).toBeNull();
  });

  it("rejects a token signed for a different policy", () => {
    const a = signCertificateToken(1, "POL-A", new Date());
    const b = signCertificateToken(2, "POL-B", new Date());
    const franken = `${a.split(".")[0]}.${b.split(".")[1]}`;
    expect(verifyCertificateToken(franken)).toBeNull();
  });

  it("rejects malformed input without throwing", () => {
    expect(verifyCertificateToken("")).toBeNull();
    expect(verifyCertificateToken("not-a-token")).toBeNull();
    expect(verifyCertificateToken("a.b.c.d")).toBeNull();
  });
});
