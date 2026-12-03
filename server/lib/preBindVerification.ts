/**
 * preBindVerification.ts — 2026-12-04 (W33, FWA "make-it-impossible" control 2).
 *
 * PRE-BIND VERIFICATION GATE. Before any policy is bound, the customer's
 * identity must be verified against the verification hub's durable results
 * (verification_results, W19 — NIN via NIMC, BVN via NIBSS, sha256 blind
 * index). Product-as-data severity:
 *
 *   STRICT coverage types (motor, life, health, property, group_life):
 *     a 'verified' identity result is REQUIRED. post_issue_review is NOT
 *     accepted (identity fraud on high-severity products is the top FWA
 *     vector); missing identity data or a failed/unavailable check blocks
 *     the bind (fail-closed).
 *
 *   STANDARD coverage types (micro, credit, travel, agriculture, ...):
 *     'verified' OR 'post_issue_review' is accepted (the W19
 *     degrade-never-block design for mass-market micro products), but the
 *     decision is persisted either way. Missing identity data blocks too —
 *     an unidentifiable policyholder cannot be bound.
 *
 * Every evaluation appends a pre_bind_verifications row (migration 0126) —
 * the gate is itself auditable.
 */
import { createHash } from "node:crypto";

import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

import { customers } from "../../drizzle/schema";
import { verificationResults } from "../../drizzle/schema.w19";
import { preBindVerifications } from "../../drizzle/schema.enhancements";
import type { getDb } from "../db";
import { decryptPii } from "./piiCrypto";

type GateDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const STRICT_VERIFICATION_COVERAGE_TYPES = [
  "motor",
  "life",
  "health",
  "property",
  "group_life",
] as const;

function sha256Digits(value: string): string {
  return createHash("sha256").update(value.replace(/\D/g, "")).digest("hex");
}

export interface PreBindDecision {
  allowed: boolean;
  verificationType: "nin" | "bvn" | null;
  status: string | null;
  reason: string;
}

/**
 * Evaluate the gate and persist the decision row. Throws PRECONDITION_FAILED
 * (fail-closed) when the bind must be blocked.
 */
export async function assertPreBindVerification(
  db: GateDb,
  input: { customerId: number; productId: number; coverageType: string },
): Promise<PreBindDecision> {
  const strict = (STRICT_VERIFICATION_COVERAGE_TYPES as readonly string[]).includes(
    input.coverageType,
  );

  const [customer] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, input.customerId))
    .limit(1);
  if (!customer) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `prebind_customer_missing: customer ${input.customerId} not found — bind refused (fail-closed)`,
    });
  }

  const nin = decryptPii(customer.nin);
  const bvn = decryptPii(customer.bvn);

  async function lookup(
    type: "nin" | "bvn",
    plaintext: string | null,
  ): Promise<{ status: string } | null> {
    if (!plaintext) return null;
    const hash = sha256Digits(plaintext);
    const [row] = await db
      .select({ status: verificationResults.status })
      .from(verificationResults)
      .where(
        and(
          eq(verificationResults.verificationType, type),
          eq(verificationResults.subjectRefHash, hash),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  const ninResult = await lookup("nin", nin);
  const bvnResult = await lookup("bvn", bvn);
  const best =
    ninResult?.status === "verified"
      ? { verificationType: "nin" as const, status: ninResult.status }
      : bvnResult?.status === "verified"
        ? { verificationType: "bvn" as const, status: bvnResult.status }
        : ninResult
          ? { verificationType: "nin" as const, status: ninResult.status }
          : bvnResult
            ? { verificationType: "bvn" as const, status: bvnResult.status }
            : null;

  const acceptable = strict
    ? best?.status === "verified"
    : best != null && (best.status === "verified" || best.status === "post_issue_review");

  const decision: PreBindDecision = {
    allowed: acceptable,
    verificationType: best?.verificationType ?? null,
    status: best?.status ?? null,
    reason: !best
      ? `no identity verification result on file (nin=${nin ? "present" : "absent"}, bvn=${bvn ? "present" : "absent"})`
      : acceptable
        ? `identity ${best.status} via ${best.verificationType}`
        : `identity status '${best.status}' insufficient for ${strict ? "strict" : "standard"} coverage type '${input.coverageType}'`,
  };

  await db.insert(preBindVerifications).values({
    customerId: input.customerId,
    productId: input.productId || null,
    coverageType: input.coverageType,
    verificationType: decision.verificationType,
    status: decision.status,
    decision: decision.allowed ? "allowed" : "blocked",
    reason: decision.reason,
  });

  if (!decision.allowed) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `prebind_verification_failed: customer ${input.customerId} cannot bind coverage type ` +
        `'${input.coverageType}' — ${decision.reason} (fail-closed)`,
    });
  }
  return decision;
}
