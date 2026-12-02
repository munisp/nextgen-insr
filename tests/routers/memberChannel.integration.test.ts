/**
 * memberChannel.integration.test.ts — 2026-12-02 W15 fix cycle 3
 *
 * REAL integration tests for channelFileClaim idempotency against the
 * ACTUAL PGlite database and ACTUAL drizzle SQL generation.
 *
 * Harness (proven by globalSetup + drizzle-kit push):
 *   - DB: REAL PGlite wire-protocol server (single fork, shared connection)
 *     globalSetup.ts:165-178 spawns PGlite child + runs drizzle-kit push.
 *   - Redis: REAL mini-Redis RESP server (in-process, SET/PX/NX faithful)
 *     globalSetup.ts:90-98 starts mini-Redis at port 6381 if no REDIS_URL.
 *   - Schema: pushed from drizzle/schema.ts including claims.dedupKey
 *   - Router: integrationRouter in helpers/trpc.ts:122 mounts memberChannel
 *     under the production path, so calls traverse the real middleware chain.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import { eq, count } from "drizzle-orm";
import { getDb } from "../../server/db";
import { customers, policies, insuranceProducts, claims } from "../../drizzle/schema";
import { callerFor, expectCounted as expect } from "../integration/helpers/trpc";
import { getRedisClient } from "../../server/lib/redisClient";

const FILE = "memberChannel";

// ── Fixtures ─────────────────────────────────────────────────────────────────
const TEST_PHONE = "08091234567";
const TEST_POLICY_NUMBER = "POL-W15-001";
let customerId = 0;
let policyId = 0;
let productId = 0;

async function seedFixtures(): Promise<void> {
  const db = (await getDb())!;

  // Seed insurance product (required FK for policies.productId).
  const [product] = await db
    .insert(insuranceProducts)
    .values({
      productCode: "PROD-W15-001",
      name: "W15 Test Motor Product",
      description: "Integration test product",
      coverageType: "motor",
      minPremium: "1000.00",
      maxCoverageAmount: "500000.00",
      isActive: true,
    })
    .returning();
  productId = product!.id;

  // Seed customer.
  const [cust] = await db
    .insert(customers)
    .values({
      firstName: "W15",
      lastName: "Test",
      phone: TEST_PHONE,
      email: "w15@test.local",
      status: "active",
      kycLevel: 2,
    })
    .returning();
  customerId = cust!.id;

  // Seed active policy for the customer.
  const [policy] = await db
    .insert(policies)
    .values({
      policyNumber: TEST_POLICY_NUMBER,
      productId: productId,
      customerId: customerId,
      status: "active",
      coverageType: "motor",
      sumInsured: "500000.00",
      annualPremium: "50000.00",
      startDate: new Date("2026-01-01"),
      endDate: new Date("2027-01-01"),
    })
    .returning();
  policyId = policy!.id;
}

async function clearRateLimitKeys(phone: string): Promise<void> {
  const normalized = phone.replace(/\D/g, "");
  try {
    const redis = getRedisClient();
    await redis.del(
      `ratelimit:claim:hour:${normalized}`,
      `ratelimit:claim:day:${normalized}`
    );
  } catch {
    // If Redis is unavailable, the rate limiter will fail-closed;
    // clearing is best-effort.
  }
}

// ── Shared claim input (deterministic dedup key) ─────────────────────────────
const baseClaimInput = {
  phone: TEST_PHONE,
  policyNumber: TEST_POLICY_NUMBER,
  claimType: "motor",
  incidentDescription: "Integration test incident — front bumper scratch",
  claimedAmount: 25000,
  incidentDate: "2026-12-02T10:00:00.000Z",
};

describe("memberChannel.channelFileClaim (integration, real DB)", () => {
  beforeAll(async () => {
    await seedFixtures();
    await clearRateLimitKeys(TEST_PHONE);
  });

  afterAll(async () => {
    const db = (await getDb())!;
    // Clean up this file's fixtures.
    await db.delete(claims).where(eq(claims.policyId, policyId));
    await db.delete(policies).where(eq(policies.policyNumber, TEST_POLICY_NUMBER));
    await db.delete(customers).where(eq(customers.phone, TEST_PHONE));
    await db.delete(insuranceProducts).where(eq(insuranceProducts.productCode, "PROD-W15-001"));
    console.log(`[integration] ${FILE}: assertions counted by vitest`);
  });

  // ── Test 1: Sequential replay ─────────────────────────────────────────────
  it("sequential replay: second identical call returns same claimNumber, one row", async () => {
    const caller = callerFor(null); // publicProcedure — no auth required

    // First submission — fresh insert.
    const r1 = await caller.memberChannel.channelFileClaim(baseClaimInput);
    expect(r1.idempotent).toBe(false);
    expect(typeof r1.claimNumber).toBe("string");
    expect(r1.claimNumber).toMatch(/^CLM-/);

    // Second submission — identical inputs → replay.
    const r2 = await caller.memberChannel.channelFileClaim(baseClaimInput);
    expect(r2.idempotent).toBe(true);
    expect(r2.claimNumber).toBe(r1.claimNumber);

    // DB-level evidence: exactly ONE claims row for this claimNumber.
    const db = (await getDb())!;
    const [countRow] = await db
      .select({ c: count() })
      .from(claims)
      .where(eq(claims.claimNumber, r1.claimNumber));
    expect(Number(countRow?.c ?? 0)).toBe(1);
  });

  // ── Test 2: Concurrent replay ─────────────────────────────────────────────
  it("concurrent replay: Promise.all identical calls → same claimNumber, one row", async () => {
    const db = (await getDb())!;

    // Use a DIFFERENT phone/policy to guarantee a fresh dedupKey
    // and avoid rate-limit bucket interference from the sequential test.
    const [cust2] = await db
      .insert(customers)
      .values({
        firstName: "W15",
        lastName: "Concurrent",
        phone: "08091234568",
        email: "w15c@test.local",
        status: "active",
        kycLevel: 2,
      })
      .returning();
    const [policy2] = await db
      .insert(policies)
      .values({
        policyNumber: "POL-W15-002",
        productId: productId,
        customerId: cust2!.id,
        status: "active",
        coverageType: "motor",
        sumInsured: "500000.00",
        annualPremium: "50000.00",
        startDate: new Date("2026-01-01"),
        endDate: new Date("2027-01-01"),
      })
      .returning();

    const concurrentInput = {
      phone: "08091234568",
      policyNumber: "POL-W15-002",
      claimType: "motor" as const,
      incidentDescription: "Concurrent crash test — side swipe",
      claimedAmount: 15000,
      incidentDate: "2026-12-02T11:00:00.000Z",
    };

    await clearRateLimitKeys("08091234568");
    const caller = callerFor(null);

    // Fire two identical submissions in parallel.
    const [r1, r2] = await Promise.all([
      caller.memberChannel.channelFileClaim(concurrentInput),
      caller.memberChannel.channelFileClaim(concurrentInput),
    ]);

    // Both must resolve successfully (HTTP 200 equivalent in tRPC).
    expect(r1.claimNumber).toBe(r2.claimNumber);

    // Exactly ONE row in the DB for this dedupKey.
    const dedupKeyRow = await db
      .select({ dedupKey: claims.dedupKey })
      .from(claims)
      .where(eq(claims.claimNumber, r1.claimNumber))
      .limit(1);
    const dedupKey = dedupKeyRow[0]?.dedupKey;
    expect(dedupKey).toBeTruthy();

    const [countRow] = await db
      .select({ c: count() })
      .from(claims)
      .where(eq(claims.dedupKey, dedupKey!));
    expect(Number(countRow?.c ?? 0)).toBe(1);

    // At least one must have been detected as a replay.
    expect(r1.idempotent || r2.idempotent).toBe(true);

    // Cleanup for this test's fixtures.
    await db.delete(claims).where(eq(claims.policyId, policy2!.id));
    await db.delete(policies).where(eq(policies.id, policy2!.id));
    await db.delete(customers).where(eq(customers.id, cust2!.id));
  });
});
