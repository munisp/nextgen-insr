/**
 * W8-A item 3 — memberChannel phone-scoped surface (WhatsApp backend).
 * REAL PGlite DB; gateway calls fail honestly unconfigured (no
 * PAYSTACK_SECRET_KEY in the harness) — initiation is asserted to refuse
 * PRECONDITION_FAILED with NO payment row written (fail-closed for funds).
 */

import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";

import { getDb } from "../../server/db";
import {
  customers,
  kycSessions,
  policies,
  premiumPayments,
  users,
  insuranceProducts,
} from "../../drizzle/schema";
import { premiums } from "../../drizzle/schema.additions";
import { memberChannelRouter } from "../../server/routers/memberChannel";

let seq = 920000;

async function seedMemberWithDuePremium() {
  const db = (await getDb())!;
  const id = ++seq;
  await db.insert(users).values({
    id,
    keycloakSub: String(id),
    email: `w8a-ch-${id}@example.test`,
    role: "user",
  });
  const phone = `+2349200${id}`;
  const [customer] = await db
    .insert(customers)
    .values({
      keycloakSub: String(id),
      firstName: "Channel",
      lastName: "Member",
      phone,
      status: "active",
    })
    .returning({ id: customers.id });
  const [product] = await db
    .insert(insuranceProducts)
    .values({
      productCode: `W8ACH-${id}`,
      name: "W8A Channel Motor",
      coverageType: "motor",
      isActive: true,
    })
    .returning({ id: insuranceProducts.id });
  const [policy] = await db
    .insert(policies)
    .values({
      policyNumber: `POL-W8A-${id}`,
      productId: product.id,
      customerId: customer.id,
      status: "bound",
      coverageType: "motor",
      sumInsured: "2000000",
      annualPremium: "18500",
      startDate: new Date(),
      endDate: new Date(Date.now() + 365 * 86_400_000),
      renewalDate: new Date(Date.now() + 365 * 86_400_000),
    })
    .returning({ id: policies.id });
  const [premium] = await db
    .insert(premiums)
    .values({
      policyId: policy.id,
      customerId: customer.id,
      premiumRef: `PRM-W8A-${id}`,
      amount: "18500",
      dueDate: new Date(),
      status: "due",
    })
    .returning({ id: premiums.id });
  return { userId: id, customerId: customer.id, phone, policyId: policy.id, premiumId: premium.id };
}

describe("W8-A item 3 — memberChannel surface", () => {
  it("channelPremiumDue: real due rows for the phone's own customer; unknown phone non-enumerating", async () => {
    const m = await seedMemberWithDuePremium();
    const res = await memberChannelRouter.createCaller({} as never)
      .channelPremiumDue({ phone: m.phone });
    expect(res.found).toBe(true);
    expect(res.due.length).toBe(1);
    expect(res.due[0].premiumId).toBe(m.premiumId);
    expect(Number(res.due[0].amount)).toBe(18500);

    // Local-form phone resolves too (0… vs +234…).
    const local = await memberChannelRouter.createCaller({} as never)
      .channelPremiumDue({ phone: `0${m.phone.slice(4)}` });
    expect(local.found).toBe(true);

    const unknown = await memberChannelRouter.createCaller({} as never)
      .channelPremiumDue({ phone: "+2340000000001" });
    expect(unknown.found).toBe(false);
    expect(unknown.due.length).toBe(0);
  });

  it("channelInitiatePremiumPayment: unconfigured gateway refuses PRECONDITION_FAILED, writes NOTHING", async () => {
    const db = (await getDb())!;
    const m = await seedMemberWithDuePremium();
    await expect(
      memberChannelRouter.createCaller({} as never).channelInitiatePremiumPayment({
        phone: m.phone,
        premiumId: m.premiumId,
        idempotencyKey: "w8a-test-idem-key-0001",
      })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Fail-closed for funds: no payment row, premium row untouched.
    const rows = await db
      .select({ n: sql<number>`count(*)` })
      .from(premiumPayments)
      .where(eq(premiumPayments.policyId, m.policyId));
    expect(Number(rows[0].n)).toBe(0);
    const [premium] = await db
      .select()
      .from(premiums)
      .where(eq(premiums.id, m.premiumId));
    expect(premium.status).toBe("due");
    expect(premium.paymentRef).toBeNull();
  });

  it("channelInitiatePremiumPayment: foreign premium is non-enumerating NOT_FOUND", async () => {
    const a = await seedMemberWithDuePremium();
    const b = await seedMemberWithDuePremium();
    await expect(
      memberChannelRouter.createCaller({} as never).channelInitiatePremiumPayment({
        phone: a.phone,
        premiumId: b.premiumId,
        idempotencyKey: "w8a-test-idem-key-0002",
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("channelSubmitKycDocument: lands in the SAME state machine (pending), never verified", async () => {
    const db = (await getDb())!;
    const m = await seedMemberWithDuePremium();
    const res = await memberChannelRouter.createCaller({} as never)
      .channelSubmitKycDocument({
        phone: m.phone,
        idDocType: "nin",
        idDocUrl: "https://media.example/doc123",
      });
    expect(res.status).toBe("pending");
    const [session] = await db
      .select()
      .from(kycSessions)
      .where(eq(kycSessions.id, res.sessionId));
    expect(session.status).toBe("pending");
    expect(session.type).toBe("member");
    expect(session.customerId).toBe(m.customerId);
    expect(session.idDocUrl).toBe("https://media.example/doc123");

    // A second capture reuses the pending session (no duplicates).
    const res2 = await memberChannelRouter.createCaller({} as never)
      .channelSubmitKycDocument({
        phone: m.phone,
        idDocType: "passport",
        idDocUrl: "https://media.example/doc456",
      });
    expect(res2.sessionId).toBe(res.sessionId);
    const sessions = await db
      .select({ n: sql<number>`count(*)` })
      .from(kycSessions)
      .where(eq(kycSessions.customerId, m.customerId));
    expect(Number(sessions[0].n)).toBe(1);

    const status = await memberChannelRouter.createCaller({} as never)
      .channelKycStatus({ phone: m.phone });
    expect(status).toEqual({ found: true, status: "pending" });
  });

  it("channelPolicyLifecycle: real rows; unknown phone non-enumerating", async () => {
    const m = await seedMemberWithDuePremium();
    const res = await memberChannelRouter.createCaller({} as never)
      .channelPolicyLifecycle({ phone: m.phone });
    expect(res.found).toBe(true);
    expect(res.policies[0].policyNumber).toBe(`POL-W8A-${m.userId}`);
    const unknown = await memberChannelRouter.createCaller({} as never)
      .channelPolicyLifecycle({ phone: "+2340000000002" });
    expect(unknown.found).toBe(false);
  });
});
