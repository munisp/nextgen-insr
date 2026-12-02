/**
 * claimEvents.ts — 2026-12-02 W15
 *
 * Event emission helper for claim lifecycle events.
 * Produces the same envelope as outboxEmit.ts (W13) so lead can dedupe at merge:
 *   { producing_service, schema_version, correlation_id, payload }
 *
 * Fail-silent: event emission never blocks the claim filing path.
 * (Spec principle 5: AI down -> claim routes to HUMAN queue, never auto-decline,
 * never block filing.)
 */
import { publishInsuranceEvent } from "../daprClient";
import { getDb } from "../db";
import { fluvioEventLog } from "../../drizzle/schema";

export interface ClaimEventEnvelope {
  producing_service: string;
  schema_version: string;
  correlation_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  emitted_at: string;
}

function buildEnvelope(
  eventType: string,
  payload: Record<string, unknown>,
  correlationId: string
): ClaimEventEnvelope {
  return {
    producing_service: "claims-ai-wiring",
    schema_version: "2026-12-02",
    correlation_id: correlationId,
    event_type: eventType,
    payload,
    emitted_at: new Date().toISOString(),
  };
}

/** Emit a claim.triaged event (non-blocking). */
export async function emitClaimTriaged(params: {
  claimId: number;
  claimNumber: string;
  stpEligible: boolean;
  fraudScore: number | null;
  assignedTo: string | null;
  reasons: string[];
  correlationId: string;
}): Promise<void> {
  const db = await getDb();
  const envelope = buildEnvelope(
    "claim.triaged",
    {
      claimId: params.claimId,
      claimNumber: params.claimNumber,
      stpEligible: params.stpEligible,
      fraudScore: params.fraudScore,
      assignedTo: params.assignedTo,
      reasons: params.reasons,
    },
    params.correlationId
  );
  try {
    if (db) {
      await db.insert(fluvioEventLog).values({
        topic: "claims-events",
        payload: envelope as unknown as Record<string, unknown>,
        processedAt: new Date(),
        status: "processed",
      });
    }
    await publishInsuranceEvent("claim.triaged", {
      claimId: params.claimId,
      claimNumber: params.claimNumber,
      stpEligible: params.stpEligible,
      fraudScore: params.fraudScore,
      assignedTo: params.assignedTo,
      reasons: params.reasons,
    });
  } catch {
    // Non-blocking: filing succeeds even if event bus is down.
  }
}

/** Emit a claim.intake_scored event (non-blocking). */
export async function emitClaimIntakeScored(params: {
  claimId: number;
  claimNumber: string;
  fraudScore: number | null;
  damageScore: number | null;
  duplicateFlags: string[];
  ocrStatus: string;
  correlationId: string;
}): Promise<void> {
  const envelope = buildEnvelope(
    "claim.intake_scored",
    {
      claimId: params.claimId,
      claimNumber: params.claimNumber,
      fraudScore: params.fraudScore,
      damageScore: params.damageScore,
      duplicateFlags: params.duplicateFlags,
      ocrStatus: params.ocrStatus,
    },
    params.correlationId
  );
  try {
    await publishInsuranceEvent("claim.intake_scored", envelope.payload);
  } catch {
    // Non-blocking
  }
}
