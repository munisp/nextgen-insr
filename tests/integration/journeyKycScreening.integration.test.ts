/**
 * journeyKycScreening.integration.test.ts — 2026-12-01 (T-W7A-5)
 *
 * Proves the W7-A §5 sanctions/PEP screening wiring on the JOURNEY path
 * (journey-activities.verifyKycWithNibss), with REAL boundaries only:
 *   - identity adjudication: a local HTTP stub standing in for
 *     enhanced-kyc-kyb (same pattern as individualOnboardingG2);
 *   - sanctions/PEP screening: the family-wide mini-compliance stub spawned
 *     by globalSetup (REAL /v1/screen HTTP contract), watchlist + outage
 *     driven over its /__control HTTP endpoint — no in-process mocking.
 *
 * Semantics asserted (identical to the memberIdentity path):
 *   1. provider-verified identity + screening HIT → verified=false,
 *      kyc_verifications "manual_review", customer NOT activated,
 *      failureReason carries list/score/reference;
 *   2. screening UNAVAILABLE → verified=false, row stays "pending",
 *      customer NOT activated (never a silent pass);
 *   3. provider-verified identity + screening clean → verified, activated.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, it } from "vitest";

import { customers, kycVerifications } from "../../drizzle/schema";
import { getDb } from "../../server/db";
import {
  createOrFetchCustomer,
  verifyKycWithNibss,
} from "../../server/journey-activities";
import {
  expectCounted as expect,
  getAssertionCount,
  resetAssertionCount,
} from "./helpers/trpc";

const FILE = "journeyKycScreening";
const VALID_NIN = "55555555555";
const COMPLIANCE_URL = () => process.env.COMPLIANCE_API_URL ?? "";

let kycStub: Server;

async function complianceControl(payload: Record<string, unknown>) {
  const res = await fetch(`${COMPLIANCE_URL()}/__control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(res.ok).toBe(true);
}

beforeAll(async () => {
  resetAssertionCount();
  if (!COMPLIANCE_URL()) {
    throw new Error("COMPLIANCE_API_URL unset — globalSetup must spawn the mini-compliance stub");
  }
  // Real HTTP identity-verification boundary: adjudicates verified for the
  // VALID_NIN only (same shape as enhanced-kyc-kyb).
  kycStub = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer w7a5-test-key") {
        res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const parsed = JSON.parse(body) as { nin?: string };
      const ok = parsed.nin === VALID_NIN;
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ verified: ok, status: ok ? "verified" : "failed" }),
      );
    });
  });
  await new Promise<void>((r) => kycStub.listen(0, "127.0.0.1", r));
  process.env.ENHANCED_KYC_URL = `http://127.0.0.1:${(kycStub.address() as AddressInfo).port}`;
  process.env.ENHANCED_KYC_API_KEY = "w7a5-test-key";
});

afterAll(async () => {
  await complianceControl({ action: "clear" });
  await complianceControl({ action: "mode", mode: "ok" });
  delete process.env.ENHANCED_KYC_URL;
  delete process.env.ENHANCED_KYC_API_KEY;
  await new Promise((r) => kycStub.close(r));
  console.log(`[${FILE}] assertions: ${getAssertionCount()}`);
});

describe("T-W7A-5: sanctions/PEP screening on the journey KYC path", () => {
  it("screening HIT → manual_review, verified=false, customer NOT activated, reason recorded", async () => {
    const cust = await createOrFetchCustomer({ fullName: "W7A5 Listed Person", phone: "+234701770001" });
    const db = (await getDb())!;
    const [kyc] = await db.insert(kycVerifications).values({
      customerId: cust.customerId,
      verificationType: "nin",
      documentNumber: VALID_NIN,
      status: "pending",
    }).returning();

    await complianceControl({ action: "add", name: "W7A5 Listed Person" });
    try {
      const res = await verifyKycWithNibss({ kycId: kyc.id, customerId: cust.customerId, nin: VALID_NIN });
      expect(res.verified).toBe(false);
      expect(res.failureReason).toMatch(/Sanctions\/PEP screening hit/);
      expect(res.failureReason).toMatch(/MINI-WATCHLIST/);
      expect(res.failureReason).toMatch(/score 97/);

      const [k] = await db.select().from(kycVerifications).where(eq(kycVerifications.id, kyc.id));
      expect(k.status).toBe("manual_review"); // canonical hold status
      expect(k.verifiedAt).toBeNull();
      const [c] = await db.select().from(customers).where(eq(customers.id, cust.customerId));
      expect(c.status).toBe("pending_kyc"); // never activated on a hit
    } finally {
      await complianceControl({ action: "clear" });
    }
  });

  it("screening UNAVAILABLE → row stays pending, verified=false, customer NOT activated", async () => {
    const cust = await createOrFetchCustomer({ fullName: "W7A5 Clean Person", phone: "+234701770002" });
    const db = (await getDb())!;
    const [kyc] = await db.insert(kycVerifications).values({
      customerId: cust.customerId,
      verificationType: "nin",
      documentNumber: VALID_NIN,
      status: "pending",
    }).returning();

    await complianceControl({ action: "mode", mode: "down" });
    try {
      const res = await verifyKycWithNibss({ kycId: kyc.id, customerId: cust.customerId, nin: VALID_NIN });
      expect(res.verified).toBe(false);
      expect(res.failureReason).toMatch(/screening unavailable/i);

      const [k] = await db.select().from(kycVerifications).where(eq(kycVerifications.id, kyc.id));
      expect(k.status).toBe("pending"); // honest pend — never a silent pass
      expect(k.verifiedAt).toBeNull();
      const [c] = await db.select().from(customers).where(eq(customers.id, cust.customerId));
      expect(c.status).toBe("pending_kyc");
    } finally {
      await complianceControl({ action: "mode", mode: "ok" });
    }
  });

  it("provider-verified + screening clean → verified and activated", async () => {
    const cust = await createOrFetchCustomer({ fullName: "W7A5 Clear Person", phone: "+234701770003" });
    const db = (await getDb())!;
    const [kyc] = await db.insert(kycVerifications).values({
      customerId: cust.customerId,
      verificationType: "nin",
      documentNumber: VALID_NIN,
      status: "pending",
    }).returning();

    const res = await verifyKycWithNibss({ kycId: kyc.id, customerId: cust.customerId, nin: VALID_NIN });
    expect(res.verified).toBe(true);
    expect(res.score).toBe(85);
    const [k] = await db.select().from(kycVerifications).where(eq(kycVerifications.id, kyc.id));
    expect(k.status).toBe("verified");
    const [c] = await db.select().from(customers).where(eq(customers.id, cust.customerId));
    expect(c.status).toBe("active");
  });
});
