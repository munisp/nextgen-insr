/**
 * verifiedIdentity.ts — 2026-12-04 (W33 FWA control 2 fixture honesty).
 *
 * The pre-bind verification gate (server/lib/preBindVerification.ts) is
 * fail-closed on the strict coverage types (motor/life/health/property/
 * group_life): a bind now REQUIRES a durable 'verified' verification_results
 * row matching the customer's NIN/BVN (sha256 blind index over digits).
 * These helpers put fixture customers through the SAME contract a real
 * onboarding flow produces — encrypted-at-rest PII on the customer row
 * (piiCrypto envelope) plus a provider-backed verified result — so bind-path
 * suites exercise the gate's ALLOW branch instead of being collaterally
 * blocked. Nothing here weakens or bypasses the gate.
 */
import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";

import { customers } from "../../../drizzle/schema";
import { verificationResults } from "../../../drizzle/schema.w19";
import { encryptPii } from "../../../server/lib/piiCrypto";
import type { getDb } from "../../../server/db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

let ninSeq = 10000000000;

/** Deterministic unique 11-digit NIN per call (unique (type, hash) index). */
export function nextFixtureNin(): string {
  return String(++ninSeq);
}

/**
 * Give an existing fixture customer a verified NIN identity: encrypts the
 * NIN onto the customer row (production write path) and records the
 * provider-verified result the W19 hub would have persisted.
 */
export async function markCustomerVerified(db: Db, customerId: number): Promise<string> {
  const nin = nextFixtureNin();
  await db.update(customers).set({ nin: encryptPii(nin) }).where(eq(customers.id, customerId));
  await db.insert(verificationResults).values({
    verificationType: "nin",
    subjectRefHash: createHash("sha256").update(nin).digest("hex"),
    status: "verified",
    provider: "nimc",
    providerRef: `FIXTURE-${customerId}`,
    verifiedAt: new Date(),
  });
  return nin;
}

/**
 * Ensure a fixture customer ROW exists at the given id (some legacy suites
 * reference bare customer ids without seeding the row) and give it a
 * verified NIN identity. Idempotent-safe for repeated suite runs.
 */
export async function ensureVerifiedCustomer(db: Db, customerId: number): Promise<string> {
  await db
    .insert(customers)
    .values({
      id: customerId,
      firstName: "Fixture",
      lastName: "Verified",
      phone: `+2349${String(customerId).slice(-9)}`.slice(0, 15),
      status: "active",
    } as typeof customers.$inferInsert)
    .onConflictDoNothing();
  return markCustomerVerified(db, customerId);
}
