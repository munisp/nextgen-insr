// @ts-check
/**
 * claimSlaSweep.ts — 2026-12-01 (W5-B item 4)
 *
 * Cron entry point for the claims SLA engine (server/lib/claimSla.ts):
 * per-LoB NAICOM-aligned targets (claim_sla_targets), breach detection into
 * claim_sla_breaches (idempotent), escalation of settlement-window breaches
 * to status 'escalated' with workflow events.
 *
 * REGISTRATION (applied at merge by the lead — server/_core/index.ts is
 * outside the W5-B partition): schedule runClaimSlaSweep() on the same
 * cadence pattern as runDisputeAutoEscalation (every 15 minutes), e.g.
 *   import { runClaimSlaSweep } from "./cron/claimSlaSweep";
 *   setInterval(() => { runClaimSlaSweep().catch(...); }, 15 * 60 * 1000);
 * It is also runnable on demand via the admin tRPC mutation
 * insuranceWorkflows.runClaimSlaSweep.
 */
import { logger } from "../_core/logger";
import { getDb } from "../db";
import { sweepClaimSlaBreaches } from "../lib/claimSla";

export async function runClaimSlaSweep() {
  logger.info("[Cron] Running claims SLA breach sweep");
  const db = await getDb();
  if (!db) {
    logger.warn("[Cron] No DB — skipping claims SLA sweep");
    return { checked: 0, ackBreaches: 0, firstResponseBreaches: 0, settlementBreaches: 0, escalated: 0 };
  }

  try {
    const result = await sweepClaimSlaBreaches(db);
    // 2026-12-04 (W35, Premiere C4): credit accrued SLA penalties — the
    // ₦5,000/working-day promise is paid automatically, without the customer
    // asking. Fail-loud per penalty inside the credit engine; the sweep
    // itself reports aggregate counts.
    const { creditSlaPenalties } = await import("../lib/claimSlaPenalty");
    const penalties = await creditSlaPenalties(db).catch((e: Error) => {
      logger.error({ err: e.message }, "[Cron] SLA penalty credit pass failed");
      return { attempted: 0, credited: 0, failed: 0 };
    });
    logger.info(
      {
        checked: result.checked,
        ackBreaches: result.ackBreaches,
        firstResponseBreaches: result.firstResponseBreaches,
        settlementBreaches: result.settlementBreaches,
        escalated: result.escalated,
        penaltyCredited: penalties.credited,
        penaltyFailed: penalties.failed,
      },
      "[Cron] Claims SLA sweep complete",
    );
    return { ...result, penalties };
  } catch (err) {
    // Fail-loud at the ops surface: a misconfigured/unreadable targets table
    // must page, not silently skip (the engine itself is fail-closed).
    logger.error({ err: (err as Error).message }, "[Cron] Claims SLA sweep error");
    return {
      checked: 0, ackBreaches: 0, firstResponseBreaches: 0, settlementBreaches: 0, escalated: 0,
      error: (err as Error).message,
    };
  }
}
