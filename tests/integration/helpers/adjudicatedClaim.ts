/**
 * adjudicatedClaim.ts — 2026-12-04 (W33 FWA control 3 fixture honesty).
 *
 * The settlement tri-lock (server/lib/claimsTriLock.ts) refuses to pay any
 * claim that lacks durable adjudication evidence (LOCK 1: a 'claim.approved'
 * workflow event / STP decision / approval audit entry) or fraud clearance
 * (LOCK 2: a fraud_assessments row). Suites that seed a claim directly in
 * status 'approved' and then exercise the REAL settle path must therefore
 * also record the evidence the real adjudication pipeline would have
 * written. This helper writes exactly that — nothing here weakens the
 * tri-lock; it makes the fixtures honest about the pipeline they skipped.
 */
import { eq } from "drizzle-orm";

import { claimWorkflowEvents, fraudAssessments } from "../../../drizzle/schema";
import type { getDb } from "../../../server/db";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/**
 * Record the durable adjudication + fraud-clearance evidence a real
 * approval produces, for a fixture claim seeded directly in 'approved'.
 */
export async function recordAdjudicationEvidence(
  db: Db,
  claimId: number,
  policyId?: number,
): Promise<void> {
  await db.insert(claimWorkflowEvents).values({
    claimId,
    eventType: "claim.approved",
    fromStatus: "under_review",
    toStatus: "approved",
    payload: { fixture: "W33 tri-lock honest adjudication evidence" },
  } as typeof claimWorkflowEvents.$inferInsert);
  await db.insert(fraudAssessments).values({
    claimId,
    policyId: policyId ?? null,
    score: "0.05000",
    riskBand: "low",
    modelVersion: "fixture-v1",
    features: { fixture: true },
  });
}
