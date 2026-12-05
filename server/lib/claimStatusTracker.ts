/**
 * claimStatusTracker.ts — 2026-12-05 (W44b): Lemonade-inspired claim status
 * tracker. Maps the raw claim_workflow_events audit trail (which is written
 * for adjusters, auditors and machines) into a member-friendly timeline:
 * every stage gets a plain-English label and description, and the member
 * sees WHERE their claim sits in the canonical journey.
 *
 * Pure: no I/O. memberClaims.statusTimeline does the ownership check
 * (claims.claimantId = ctx.user.id, NOT_FOUND on miss — non-enumerating)
 * and fetches the real event rows; this module only maps them.
 *
 * Honesty contract:
 *   - only real event rows are rendered — no fabricated stages;
 *   - an event type we do not recognize renders with its raw name
 *     (label "Other update"), never silently dropped or guessed;
 *   - the current stage is derived from the claim's LIVE status column,
 *     not from replaying events — the status column is authoritative.
 */

export interface ClaimTimelineEvent {
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  notes: string | null;
  createdAt: Date;
}

export interface ClaimTimelineStep {
  /** Raw event type (machine-readable). */
  eventType: string;
  /** Member-facing plain label. */
  label: string;
  /** One plain sentence explaining what happened. */
  description: string;
  toStatus: string | null;
  at: string; // ISO
}

export interface ClaimTimeline {
  /** Canonical member journey stages, in order. */
  stages: string[];
  /** Index into stages for the claim's CURRENT live status (-1 if off-path). */
  currentStageIndex: number;
  /** Current live status (authoritative). */
  currentStatus: string;
  /** Mapped timeline, oldest → newest. */
  steps: ClaimTimelineStep[];
}

/** Canonical member journey — the PWA progress bar renders these. */
const STAGES = ["submitted", "under_review", "investigation", "approved", "paid"] as const;

const EVENT_PLAIN: Record<string, { label: string; description: string }> = {
  "claim.filed": { label: "Claim filed", description: "Your claim was submitted and is in the queue." },
  "claim.under_review": { label: "Under review", description: "An adjuster has started reviewing your claim." },
  "claim.documents_requested": { label: "Documents requested", description: "The adjuster needs more documents from you." },
  "claim.approved": { label: "Approved", description: "Your claim was approved. Payment is being prepared." },
  "claim.partially_approved": { label: "Partially approved", description: "Your claim was approved for a reduced amount." },
  "claim.rejected": { label: "Rejected", description: "Your claim was declined. You may appeal this decision." },
  "claim.fraud_hold": { label: "Under investigation", description: "Your claim is being checked by our review team. No action is needed from you unless we contact you." },
  "claim.assigned": { label: "Adjuster assigned", description: "Your claim was assigned to an adjuster." },
  "claim.paid": { label: "Paid", description: "The payout has been made to your beneficiary." },
  "claim.closed": { label: "Closed", description: "Your claim file has been closed." },
  "claim.appealed": { label: "Appealed", description: "Your appeal has been received and will be reviewed." },
  "claim.escalated": { label: "Escalated", description: "Your claim was escalated for senior review." },
};

/** Map one raw event row into a member step. Unknown types render honestly. */
export function mapTimelineEvent(e: ClaimTimelineEvent): ClaimTimelineStep {
  const known = EVENT_PLAIN[e.eventType];
  return {
    eventType: e.eventType,
    label: known?.label ?? "Other update",
    description:
      known?.description ??
      `A ${e.eventType.replace(/^claim\./, "").replace(/_/g, " ")} update was recorded on your claim.`,
    toStatus: e.toStatus,
    at: e.createdAt.toISOString(),
  };
}

/** Build the full timeline view from live status + ordered event rows. */
export function buildClaimTimeline(currentStatus: string, events: ClaimTimelineEvent[]): ClaimTimeline {
  const idx = (STAGES as readonly string[]).indexOf(currentStatus);
  return {
    stages: [...STAGES],
    currentStageIndex: idx,
    currentStatus,
    steps: events.map(mapTimelineEvent),
  };
}

export { STAGES as CLAIM_TRACKER_STAGES };
