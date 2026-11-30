/**
 * Canonical KYC session status machine (2026-12-01, W7-A).
 *
 * BEFORE this module, kyc_sessions.status had three writers producing three
 * different "success" values — "completed" (kyc.ts agent liveness+doc path),
 * "approved" (agentKyc.ts admin approval) and "verified" (memberIdentity.ts
 * provider adjudication) — while readers gated on only one of them, so a
 * session that was legitimately approved through one path silently failed
 * the gate of another. Migration drizzle/0105_w7a_kyb.sql rewrites existing
 * "completed"/"approved" rows to the canonical "verified".
 *
 * State machine (fail-closed: an unknown status is NEVER treated as success):
 *
 *   pending ──► liveness_passed ──► document_passed ──► verified   (agent flow)
 *   pending ──► verified                                          (provider adjudication / admin approval)
 *   pending ──► rejected                                          (adjudicated failure)
 *   pending ──► manual_review                                     (sanctions hit — compliance must resolve)
 *   liveness_failed / document_failed                             (retryable intermediate failures)
 *   manual_review ──► verified | rejected                         (admin/compliance resolution)
 *   verified ──► expired                                          (TTL sweep — server/cron/kycExpiryCheck.ts)
 *
 * "verified" is the ONLY status that satisfies KYC completion gates.
 */
export const KYC_SESSION_STATUSES = [
  "pending",
  "liveness_passed",
  "liveness_failed",
  "document_passed",
  "document_failed",
  "verified",
  "rejected",
  "manual_review",
  "expired",
] as const;

export type KycSessionStatus = (typeof KYC_SESSION_STATUSES)[number];

/** The only status that satisfies a KYC completion gate. */
export const KYC_STATUS_VERIFIED: KycSessionStatus = "verified";

const KNOWN: ReadonlySet<string> = new Set(KYC_SESSION_STATUSES);

export function isKnownKycSessionStatus(status: unknown): status is KycSessionStatus {
  return typeof status === "string" && KNOWN.has(status);
}

/**
 * Fail-closed gate check: returns true ONLY for the canonical verified
 * status. Unknown/legacy/null statuses return false (never silently pass).
 */
export function isKycVerified(status: unknown): boolean {
  return status === KYC_STATUS_VERIFIED;
}

/**
 * Strict validator for code paths that must not proceed on an unknown
 * status (e.g. admin review transitions). Throws on anything outside the
 * canonical enum — fail-closed by construction.
 */
export function assertKnownKycSessionStatus(status: unknown): KycSessionStatus {
  if (!isKnownKycSessionStatus(status)) {
    throw new Error(`Unknown kyc_sessions status (fail-closed): ${String(status)}`);
  }
  return status;
}
