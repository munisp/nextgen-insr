/**
 * w5bClaimsIntegrity.integration.test.ts — 2026-12-01 (W5-B) against the
 * REAL PG (PGlite) schema + mini-Redis + mini-TigerBeetle. No mocks.
 *
 *  Item 1 — pre-settlement fraud gate (claimFraudGate + claimSettlement):
 *    flagged claims and over-threshold scores BLOCK settlement and hold the
 *    claim to 'investigation'; a scoring outage fails CLOSED (no silent
 *    settle); every gate evaluation appends a real fraud_assessments row.
 *  Item 3 — settle-path convergence: the journey activity now runs the SAME
 *    core — deductible netting, RBNS close, guarded flip all apply.
 *  Item 5 — claim_stp_tiers: a seeded tier makes fraudGateRequired() true
 *    and resolveStpRoute enforces the fraud bound (null score → staff_queue).
 *  Item 4 — claims SLA engine: seeded targets, breach detection, settlement
 *    breach escalation to 'escalated' (previously a dead state).
 *  Item 6 — exclusions: an active matching exclusion blocks APPROVAL at
 *    adjudication; rejections stay allowed.
 *
 * Ids 975xxx / claim numbers W5B-* are unique to this file.
 */
import { eq, sql } from "drizzle-orm";
import { describe, it, beforeAll } from "vitest";

import {
  beneficiaries,
  claims,
  claimWorkflowEvents,
  fraudAssessments,
  insuranceProducts,
  policies,
  stakeholderProfiles,
} from "../../drizzle/schema";
import { getDb } from "../../server/db";
import { settleClaimPayment as activitySettleClaimPayment } from "../../server/journey-activities";
import { fraudGateRequired, loadStpTiers } from "../../server/lib/stpPolicy";
import { resolveStpRoute } from "../../server/lib/claimsJourneyPolicy";
import { sweepClaimSlaBreaches, loadClaimSlaTargets } from "../../server/lib/claimSla";
import { exclusionMatches, normalizeExclusionCode } from "../../server/lib/claimExclusions";
import {
  callerFor,
  adminUser,
  approverUser,
  expectCounted as expect,
  expectTrpcError,
  resetAssertionCount,
} from "./helpers/trpc";
// 2026-12-04 (W33): settlement tri-lock honest adjudication fixtures.
import { recordAdjudicationEvidence } from "./helpers/adjudicatedClaim";

const NOW = Date.now();
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

const CUSTOMER_ID = 975021;
const ADJUSTER_USER_ID = 975042;

let productId: number;

async function seedPolicy(over: Partial<typeof policies.$inferInsert> & { policyNumber: string }) {
  const db = (await getDb())!;
  const [p] = await db.insert(policies).values({
    productId,
    customerId: CUSTOMER_ID,
    coverageType: "motor",
    status: "active",
    sumInsured: "500000.00",
    annualPremium: "10000.00",
    startDate: new Date(NOW - 100 * DAY),
    endDate: new Date(NOW + 265 * DAY),
    ...over,
  } as typeof policies.$inferInsert).returning();
  return p;
}

async function seedClaim(
  policyId: number,
  suffix: string,
  status: string,
  amounts: { claimed: string; approved?: string },
  extra: Partial<typeof claims.$inferInsert> = {},
) {
  const db = (await getDb())!;
  const [c] = await db.insert(claims).values({
    claimNumber: `W5B-${suffix}`,
    policyId,
    claimantId: CUSTOMER_ID,
    status,
    claimType: "motor_accident",
    incidentDate: new Date(NOW - 10 * DAY),
    reportedDate: new Date(NOW - 10 * DAY),
    claimedAmount: amounts.claimed,
    approvedAmount: amounts.approved,
    incidentDescription: `W5-B seeded claim ${suffix}`,
    ...extra,
  } as typeof claims.$inferInsert).returning();
  return c;
}

beforeAll(async () => {
  resetAssertionCount();
  const db = (await getDb())!;

  // Production seeds replicated (PGlite pushes schema.ts; no SQL migrations):
  // heuristic-v1 weights (migration 0059), settle block threshold (0102),
  // NAICOM-aligned SLA targets (0102).
  await db.execute(sql`
    INSERT INTO system_config (key, value, description, "updatedBy") VALUES
      ('mlScoring.claimRisk.weights', '{"amountToPremiumRatio":0.40,"claimantHistoryCount":0.20,"policyAgeDays":0.15,"priorFraudFlag":0.25}', 'migration 0059 seed', 'w5b-test'),
      ('claims.fraud.settleBlockThreshold', '0.66', 'migration 0102 seed', 'w5b-test')
    ON CONFLICT (key) DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO claim_sla_targets (lob, ack_sla_hours, first_response_sla_hours, settlement_sla_days)
    VALUES ('life', 24, 72, 30), ('non_life', 24, 72, 90), ('*', 24, 72, 90)
    ON CONFLICT (lob) DO NOTHING
  `);

  const [prod] = await db.insert(insuranceProducts).values({
    productCode: "W5B-MOTOR-1",
    name: "W5B Test Motor",
    coverageType: "motor",
    description: "W5-B integration test product",
  } as typeof insuranceProducts.$inferInsert).returning();
  productId = prod.id;

  await db.insert(stakeholderProfiles).values({
    userId: ADJUSTER_USER_ID, role: "claims_adjuster", maxClaimAuthority: "100000000.00", isActive: true,
  } as typeof stakeholderProfiles.$inferInsert).onConflictDoNothing();
});

describe("W5-B item 1: pre-settlement fraud gate (staff path)", () => {
  it("a claim flagged isFraudSuspected is held to investigation and never pays", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-FG-1" });
    await db.insert(beneficiaries).values({
      policyId: p.id, name: "FG Beneficiary", relationship: "spouse", percentage: "100", nationalId: "W5B-NIN-1",
    });
    const c = await seedClaim(p.id, "FG-1", "approved", { claimed: "5000", approved: "5000" });
    // Journey/ML fraud check had flagged this claim (previously write-only).
    await db.update(claims).set({ isFraudSuspected: true, fraudScore: "0.91" }).where(eq(claims.id, c.id));
    // Staff adjudication provenance exists (system flag is not the SoD issue here).
    await db.insert(claimWorkflowEvents).values({
      claimId: c.id, eventType: "claim.approved", toStatus: "approved", triggeredBy: approverUser.id,
    });

    await expectTrpcError(
      callerFor(adminUser).insuranceWorkflows.settleClaimPayment({ claimId: c.id, paymentMethod: "bank_transfer" }),
      "PRECONDITION_FAILED",
    );
    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("investigation"); // real transition into a previously dead state
    expect(after.paidAmount).toBeNull();        // no money moved
    const holds = await db.select().from(claimWorkflowEvents)
      .where(eq(claimWorkflowEvents.claimId, c.id));
    expect(holds.some((e) => e.eventType === "claim.fraud_hold")).toBe(true);
  });

  it("an over-threshold heuristic score blocks settlement and appends a real fraud_assessments row", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-FG-2" });
    await db.insert(beneficiaries).values({
      policyId: p.id, name: "FG Beneficiary 2", relationship: "spouse", percentage: "100", nationalId: "W5B-NIN-2",
    });
    // Drive the score over 0.66 with REAL features: ratio 30000/10000 = 3
    // (n=1.0 → 0.40) + a prior fraud flag on the claimant (0.25) already
    // exceeds the threshold; history/age only add.
    await seedClaim(p.id, "FG-2-PRIOR", "rejected", { claimed: "4000" }, { isFraudSuspected: true });
    const c = await seedClaim(p.id, "FG-2", "approved", { claimed: "30000", approved: "30000" });
    await db.insert(claimWorkflowEvents).values({
      claimId: c.id, eventType: "claim.approved", toStatus: "approved", triggeredBy: approverUser.id,
    });

    await expectTrpcError(
      callerFor(adminUser).insuranceWorkflows.settleClaimPayment({ claimId: c.id, paymentMethod: "bank_transfer" }),
      "PRECONDITION_FAILED",
    );
    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("investigation");
    expect(after.isFraudSuspected).toBe(true);
    expect(Number(after.fraudScore)).toBeGreaterThanOrEqual(0.66);
    const rows = await db.select().from(fraudAssessments).where(eq(fraudAssessments.claimId, c.id));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].modelVersion).toBe("heuristic-v1");
  });

  it("a low-risk claim settles cleanly and gets its fraudScore stamped", async () => {
    const db = (await getDb())!;
    // Fresh claimant with no history/flags: ratio 4000/10000 = 0.4 (n=0.133)
    const p = await seedPolicy({ policyNumber: "W5B-FG-3", customerId: 975099 });
    await db.insert(beneficiaries).values({
      policyId: p.id, name: "FG Beneficiary 3", relationship: "spouse", percentage: "100", nationalId: "W5B-NIN-3",
    });
    const [c] = await db.insert(claims).values({
      claimNumber: "W5B-FG-3", policyId: p.id, claimantId: 975099, status: "approved",
      claimType: "motor_accident", incidentDate: new Date(NOW - 10 * DAY), reportedDate: new Date(NOW - 10 * DAY),
      claimedAmount: "4000", approvedAmount: "4000", incidentDescription: "low-risk settle",
    } as typeof claims.$inferInsert).returning();
    await db.insert(claimWorkflowEvents).values({
      claimId: c.id, eventType: "claim.approved", toStatus: "approved", triggeredBy: approverUser.id,
    });

    const res = await callerFor(adminUser).insuranceWorkflows.settleClaimPayment({
      claimId: c.id, paymentMethod: "bank_transfer",
    });
    expect(res.idempotent).toBe(false);
    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("paid");
    expect(Number(after.paidAmount)).toBe(4000);
    expect(Number(after.fraudScore)).toBeLessThan(0.66); // stamped by the gate
  });

  it("scoring outage (weights config removed) fails CLOSED — no silent settle", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-FG-4" });
    await db.insert(beneficiaries).values({
      policyId: p.id, name: "FG Beneficiary 4", relationship: "spouse", percentage: "100", nationalId: "W5B-NIN-4",
    });
    const c = await seedClaim(p.id, "FG-4", "approved", { claimed: "5000", approved: "5000" });
    await db.insert(claimWorkflowEvents).values({
      claimId: c.id, eventType: "claim.approved", toStatus: "approved", triggeredBy: approverUser.id,
    });

    // Simulate the fraud pipeline being unconfigured (service-down class).
    await db.execute(sql`DELETE FROM system_config WHERE key = 'mlScoring.claimRisk.weights'`);
    try {
      await expectTrpcError(
        callerFor(adminUser).insuranceWorkflows.settleClaimPayment({ claimId: c.id, paymentMethod: "bank_transfer" }),
        "PRECONDITION_FAILED",
      );
      const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
      expect(after.status).toBe("approved"); // NOT held (not a fraud signal), NOT paid
      expect(after.paidAmount).toBeNull();
    } finally {
      // Restore the documented seed for every later test/file.
      await db.execute(sql`
        INSERT INTO system_config (key, value, description, "updatedBy") VALUES
          ('mlScoring.claimRisk.weights', '{"amountToPremiumRatio":0.40,"claimantHistoryCount":0.20,"policyAgeDays":0.15,"priorFraudFlag":0.25}', 'migration 0059 seed', 'w5b-test')
        ON CONFLICT (key) DO NOTHING
      `);
    }
  });
});

describe("W5-B item 3: journey settle activity converged on the hardened core", () => {
  it("applies deductible netting (journeys previously paid approvedAmount GROSS)", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-UNI-1", customerId: 975098 });
    await db.insert(beneficiaries).values({
      policyId: p.id, name: "UNI Beneficiary", relationship: "spouse", percentage: "100", nationalId: "W5B-NIN-5",
    });
    const [c] = await db.insert(claims).values({
      claimNumber: "W5B-UNI-1", policyId: p.id, claimantId: 975098, status: "approved",
      claimType: "motor_accident", incidentDate: new Date(NOW - 10 * DAY), reportedDate: new Date(NOW - 10 * DAY),
      claimedAmount: "5000", approvedAmount: "5000", deductible: "500.00",
      incidentDescription: "converged-path netting check",
    } as typeof claims.$inferInsert).returning();

    // 2026-12-04 (W33): the settlement tri-lock is fail-closed — the claim
    // seeded directly in 'approved' needs the durable adjudication + fraud
    // evidence the real pipeline writes before money moves.
    await recordAdjudicationEvidence(db, c.id, p.id);
    const res = await activitySettleClaimPayment({
      claimId: c.id, approvedAmount: 5000, paymentMethod: "bank_transfer", paymentRef: "W5B-UNI-1-REF",
    });
    expect(res.settled).toBe(true);
    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("paid");
    // 5000 approved − 500 deductible = 4500 net (exact kobo; was gross 5000).
    expect(Number(after.paidAmount)).toBe(4500);
    // RBNS closing row written by the shared core (journey path had none).
    const reserves = await db.execute(sql`
      SELECT reserve_amount, reason FROM claim_reserves WHERE claim_id = ${c.id}
    `);
    expect((reserves.rows as { reason: string }[]).some((r) => r.reason === "settled_reserve_consumed")).toBe(true);
  });

  it("journey adjudication now writes approval provenance (claim_workflow_events)", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-UNI-2" });
    const c = await seedClaim(p.id, "UNI-2", "under_review", { claimed: "3000" });
    const { adjudicateClaim: activityAdjudicate } = await import("../../server/journey-activities");
    await activityAdjudicate({ claimId: c.id, decision: "approved", approvedAmount: 3000, adjusterId: ADJUSTER_USER_ID });
    const events = await db.select().from(claimWorkflowEvents).where(eq(claimWorkflowEvents.claimId, c.id));
    expect(events.some((e) => e.eventType === "claim.approved")).toBe(true);
  });
});

describe("W5-B item 5: claim_stp_tiers seeded + enforced", () => {
  it("a seeded tier with a fraud bound makes the parametric fraud gate REAL", async () => {
    const db = (await getDb())!;
    // Before this wave claim_stp_tiers had zero rows anywhere →
    // fraudGateRequired() was always false. Seed a tier for this product.
    await db.execute(sql`
      INSERT INTO claim_stp_tiers (product_id, tier_name, auto_approve_cap, max_fraud_score, is_active)
      VALUES (${productId}, 'parametric_auto', 50000.00, 60.00, true)
      ON CONFLICT (product_id, tier_name) DO NOTHING
    `);
    expect(await fraudGateRequired(productId)).toBe(true);
    const tiers = await loadStpTiers(productId);
    expect(tiers.some((t) => t.maxFraudScore != null)).toBe(true);

    // Routing proof: within cap + score under bound → auto; score over
    // bound → staff queue; NULL score (fraud service down) → staff queue
    // (fail-closed, never auto-approve).
    expect(resolveStpRoute({ claimedAmount: 40000, initiatedByStaff: true, tiers, productId, fraudScore: 50 })).toBe("auto");
    expect(resolveStpRoute({ claimedAmount: 40000, initiatedByStaff: true, tiers, productId, fraudScore: 75 })).toBe("staff_queue");
    expect(resolveStpRoute({ claimedAmount: 40000, initiatedByStaff: true, tiers, productId, fraudScore: null })).toBe("staff_queue");
    expect(resolveStpRoute({ claimedAmount: 60000, initiatedByStaff: true, tiers, productId, fraudScore: 10 })).toBe("staff_queue");
  });
});

describe("W5-B item 4: claims SLA engine", () => {
  it("detects ack + settlement breaches and escalates settlement breaches (real 'escalated' writer)", async () => {
    const db = (await getDb())!;
    const targets = await loadClaimSlaTargets(db);
    expect(targets.length).toBeGreaterThan(0);

    // Non-life (motor) claim submitted 100 days ago — past the 24h ack and
    // the 90d non-life settlement windows.
    const p = await seedPolicy({ policyNumber: "W5B-SLA-1" });
    await db.insert(claims).values({
      claimNumber: "W5B-SLA-1", policyId: p.id, claimantId: CUSTOMER_ID, status: "submitted",
      claimType: "motor_accident", incidentDate: new Date(NOW - 100 * DAY), reportedDate: new Date(NOW - 100 * DAY),
      claimedAmount: "8000", incidentDescription: "SLA breach candidate",
    } as typeof claims.$inferInsert);
    const [c] = await db.select().from(claims).where(eq(claims.claimNumber, "W5B-SLA-1"));

    const result = await sweepClaimSlaBreaches(db, { now: new Date(NOW) });
    expect(result.checked).toBeGreaterThan(0);
    expect(result.settlementBreaches).toBeGreaterThan(0);

    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("escalated"); // previously a DEAD state (no writer)
    const breaches = await db.execute(sql`
      SELECT sla_type FROM claim_sla_breaches WHERE claim_id = ${c.id} ORDER BY sla_type
    `);
    const types = (breaches.rows as { sla_type: string }[]).map((r) => r.sla_type);
    expect(types).toContain("ack");
    expect(types).toContain("settlement");

    // Idempotent: a second sweep records no NEW breach for this claim.
    const again = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM claim_sla_breaches WHERE claim_id = ${c.id}
    `);
    const before = Number((again.rows[0] as { n: number }).n);
    await sweepClaimSlaBreaches(db, { now: new Date(NOW + DAY) });
    const afterSecond = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM claim_sla_breaches WHERE claim_id = ${c.id}
    `);
    expect(Number((afterSecond.rows[0] as { n: number }).n)).toBe(before);
  });

  it("a claim inside its SLA windows is untouched", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-SLA-2" });
    // reportedDate 2h ago — inside the 24h ack / 72h first-response / 90d
    // settlement windows.
    const c = await seedClaim(p.id, "SLA-2", "submitted", { claimed: "6000" }, {
      reportedDate: new Date(NOW - 2 * 3_600_000),
    });
    await sweepClaimSlaBreaches(db, { now: new Date(NOW) });
    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("submitted");
    const breaches = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM claim_sla_breaches WHERE claim_id = ${c.id}
    `);
    expect(Number((breaches.rows[0] as { n: number }).n)).toBe(0);
  });
});

describe("W5-B item 6: exclusions enforced at adjudication", () => {
  it("matcher: normalization, exact and prefix rules", () => {
    expect(normalizeExclusionCode("  Motor Theft ")).toBe("motor_theft");
    expect(exclusionMatches("motor_theft", "motor_theft")).toBe(true);
    expect(exclusionMatches("Motor Theft", "MOTOR_THEFT")).toBe(true);
    expect(exclusionMatches("motor_theftjoyride", "motor_*")).toBe(true); // prefix rule: motor_* matches any motor_*
    expect(exclusionMatches("theft", "motor_*")).toBe(false);
    expect(exclusionMatches("motor_theft", "motor_*")).toBe(true);
    expect(exclusionMatches("fire", "motor_*")).toBe(false);
    expect(exclusionMatches("death", "")).toBe(false);
  });

  it("an active platform exclusion blocks APPROVAL; rejection stays allowed", async () => {
    const db = (await getDb())!;
    // Admin-managed rule (migration 0102 table): platform-wide exclusion of
    // claimType 'motor_accident' for this test only (removed in cleanup).
    await db.execute(sql`
      INSERT INTO claim_exclusions (product_id, exclusion_code, description, is_active)
      VALUES (NULL, 'w5b_excluded_peril', 'W5-B test exclusion', true)
    `);
    try {
      const p = await seedPolicy({ policyNumber: "W5B-EX-1" });
      const c = await seedClaim(p.id, "EX-1", "under_review", { claimed: "5000" }, { claimType: "w5b_excluded_peril" });
      await expectTrpcError(
        callerFor(approverUser).insuranceWorkflows.adjudicateClaim({
          claimId: c.id, decision: "approved", approvedAmount: 5000,
        }),
        "PRECONDITION_FAILED",
      );
      // Rejection is always allowed (exclusions gate money OUT, not declines).
      const res = await callerFor(approverUser).insuranceWorkflows.adjudicateClaim({
        claimId: c.id, decision: "rejected", rejectionReason: "excluded peril",
      });
      expect(res).toBeTruthy();
      const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
      expect(after.status).toBe("rejected");
    } finally {
      await db.execute(sql`DELETE FROM claim_exclusions WHERE exclusion_code = 'w5b_excluded_peril'`);
    }
  });

  it("a non-matching exclusion set does not block approval", async () => {
    const db = (await getDb())!;
    const p = await seedPolicy({ policyNumber: "W5B-EX-2" });
    const c = await seedClaim(p.id, "EX-2", "under_review", { claimed: "5000" });
    const res = await callerFor(approverUser).insuranceWorkflows.adjudicateClaim({
      claimId: c.id, decision: "approved", approvedAmount: 5000,
    });
    expect(res).toBeTruthy();
    const [after] = await db.select().from(claims).where(eq(claims.id, c.id));
    expect(after.status).toBe("approved");
  });
});
