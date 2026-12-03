/**
 * certificateQr.ts — 2026-12-04 (W35, Premiere U9): QR-verifiable policy
 * certificates.
 *
 * Every certificate/schedule issued at bind carries a signed verification
 * token; a traffic officer (or any third party) can verify authenticity at
 * the roadside via the public endpoint in under ten seconds WITHOUT calling
 * the insurer and WITHOUT seeing any PII.
 *
 * Design:
 *   - Token = base64url(`${policyId}.${policyNumber}.${issuedAtUnix}`) + "."
 *     + HMAC-SHA256(payload, CERTIFICATE_SIGNING_SECRET). Stateless — no
 *     verification table to keep consistent, no replay risk (the payload
 *     binds the exact policy).
 *   - Fail-closed secret: production refuses to issue/verify without
 *     CERTIFICATE_SIGNING_SECRET; dev falls back to a fixed dev key with a
 *     loud warning (same pattern as CSRF/session secrets).
 *   - Verification recomputes the HMAC in CONSTANT TIME and then checks the
 *     policy is still in force — a cancelled policy's QR must FAIL at the
 *     roadside, not authenticate.
 */
import { createHmac, timingSafeEqual } from "crypto";

import { logger } from "../_core/logger";

const DEV_FALLBACK_SECRET = "w35-dev-only-certificate-signing-secret";

function signingSecret(): string {
  const s = process.env.CERTIFICATE_SIGNING_SECRET;
  if (s && s.length >= 16) return s;
  if (process.env.NODE_ENV === "production") {
    throw new Error("CERTIFICATE_SIGNING_SECRET (>=16 chars) is required in production");
  }
  logger.warn("[CertificateQr] using dev fallback signing secret — set CERTIFICATE_SIGNING_SECRET");
  return DEV_FALLBACK_SECRET;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/** Sign a certificate payload into the printable QR token. */
export function signCertificateToken(policyId: number, policyNumber: string, issuedAt: Date): string {
  const payload = b64url(`${policyId}.${policyNumber}.${Math.floor(issuedAt.getTime() / 1000)}`);
  const sig = createHmac("sha256", signingSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export interface CertificateTokenParts {
  policyId: number;
  policyNumber: string;
  issuedAtUnix: number;
}

/**
 * Verify a QR token. Returns the parsed parts when the signature is valid,
 * null otherwise. Never throws on malformed input (public surface).
 */
export function verifyCertificateToken(token: string): CertificateTokenParts | null {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 2) return null; // base64url payload (no dots) + signature
  const payload = parts[0];
  const sig = parts[1];
  let expected: Buffer;
  try {
    expected = Buffer.from(createHmac("sha256", signingSecret()).update(payload).digest("base64url"));
  } catch {
    return null;
  }
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  const decoded = Buffer.from(payload, "base64url").toString("utf8");
  // Policy numbers may contain dots — split on FIRST and LAST dot only.
  const first = decoded.indexOf(".");
  const last = decoded.lastIndexOf(".");
  if (first <= 0 || last <= first) return null;
  const policyId = Number(decoded.slice(0, first));
  const policyNumber = decoded.slice(first + 1, last);
  const issuedAtUnix = Number(decoded.slice(last + 1));
  if (!Number.isInteger(policyId) || policyId <= 0 || !policyNumber || !Number.isFinite(issuedAtUnix)) return null;
  return { policyId, policyNumber, issuedAtUnix };
}
