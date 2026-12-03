/**
 * W8-A item 1 — member quote→bind checkout glue, honoring the W5-A bind
 * contract BOTH directions. REAL PGlite database (globalSetup), no
 * production-path mocks. The payment step itself is the REAL
 * memberPayments machinery (covered by its own W7-B6 suites); here we
 * prove the bind gate and the post-payment sync/notification honesty.
 *
 *   - approved UW application           → binds (policy "bound" + due premium)
 *   - SI > ₦50m cap, no approval        → durable referral, NO bind
 *   - no approval, SI ≤ cap (no Ollama) → canonical check REFERS (fail-closed
 *     scoring), NO bind, durable application row
 *   - bound-but-unpaid                  → sync reports unpaid, NO phantom
 *                                       confirmation; paid flip → exactly ONE
 *                                       payment_confirmation notification
 *   - foreign quote                     → NOT_FOUND (non-enumerating)
 *   - consumed quote                    → CONFLICT QUOTE_CONSUMED
 */

import { describe, expect, it } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";

import { getDb } from "../../server/db";
import {
  customers,
  insuranceProducts,
  notifications,
  policies,
  premiums,
  users,
} from "../../drizzle/schema";
import {
  policyQuotes,
  underwritingApplications,
} from "../../drizzle/schema.additions";
import { memberCheckoutRouter } from "../../server/routers/memberCheckout";
// 2026-12-04 (W33): pre-bind verification gate is fail-closed on strict
// coverage types (this suite binds "motor") — fixture members need a
// provider-verified identity, same contract as real onboarding.
import { markCustomerVerified } from "./helpers/verifiedIdentity";

let seq = 910000;

async function seedMember() {
  const db = (await getDb())!;
  const id = ++seq;
  await db.insert(users).values({
    id,
    keycloakSub: String(id),
    email: `w8a-${id}@example.test`,
    role: "user",
  });
  const [customer] = await db
    .insert(customers)
    .values({
      keycloakSub: String(id),
      firstName: "Checkout",
      lastName: "Member",
      phone: `+2349100${id}`,
      status: "active",
    })
    .returning({ id: customers.id });
  await markCustomerVerified(db, customer.id);
  return { userId: id, customerId: customer.id };
}

async function seedProduct() {
  const db = (await getDb())!;
  const id = ++seq;
  const [product] = await db
    .insert(insuranceProducts)
    .values({
      productCode: `W8A-${id}`,
      name: "W8A Test Motor",
      coverageType: "motor",
      isActive: true,
    })
    .returning({ id: insuranceProducts.id });
  return product.id;
}

async function seedQuote(
  customerId: number,
  productId: number,
  sumInsured: number
) {
  const db = (await getDb())!;
  const premiumAmount = "25000";
  const [quote] = await db
    .insert(policyQuotes)
    .values({
      customerId,
      productId,
      productName: "W8A Test Motor",
      productType: "motor",
      sumInsured: String(sumInsured),
      premiumAmount,
      status: "pending",
      validUntil: new Date(Date.now() + 86_400_000),
      // 2026-12-04 W25: quote fixtures now carry real pricing provenance
      // (getQuote writes engine+reference premium). W25 pricing governance
      // blocks provenance-less quotes fail-closed.
      metadata: {
        pricing: {
          engine: "rating_tables" as const,
          ratingEnginePremium: Number(premiumAmount),
        },
      },
    })
    .returning({ id: policyQuotes.id });
  return quote.id;
}

const callerFor = (userId: number) =>
  memberCheckoutRouter.createCaller({
    user: { id: userId, role: "user" },
    req: { headers: {} },
  } as never);

const START = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

describe("W8-A item 1 — memberCheckout bind honors the W5-A gate", () => {
  it("approved UW application → binds: policy bound + due premium + quote consumed", async () => {
    const db = (await getDb())!;
    const m = await seedMember();
    const productId = await seedProduct();
    const quoteId = await seedQuote(m.customerId, productId, 5_000_000);
    await db.insert(underwritingApplications).values({
      applicationRef: `UW-APP-${quoteId}`,
      customerId: m.userId,
      productId,
      sumInsured: "5000000",
      status: "approved",
      decisionAt: new Date(),
    });

    const res = await callerFor(m.userId).bindQuoteForCheckout({
      quoteId,
      startDate: START,
    });
    expect(res.status).toBe("bound");
    expect(res.policyNumber).toMatch(/^POL-/);
    expect(res.premiumId).toBeGreaterThan(0);

    const [policy] = await db
      .select()
      .from(policies)
      .where(eq(policies.id, res.policyId));
    expect(policy.status).toBe("bound");
    expect(Number(policy.annualPremium)).toBe(25000);

    const [due] = await db
      .select()
      .from(premiums)
      .where(eq(premiums.id, res.premiumId));
    expect(due.status).toBe("due");
    expect(due.policyId).toBe(policy.id);

    const [quote] = await db
      .select()
      .from(policyQuotes)
      .where(eq(policyQuotes.id, quoteId));
    expect(quote.status).toBe("converted");

    // Duplicate bind → QUOTE_CONSUMED (idempotent claim).
    await expect(
      callerFor(m.userId).bindQuoteForCheckout({ quoteId, startDate: START })
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("SI above ₦50m authority cap without approval → durable referral, NO bind", async () => {
    const db = (await getDb())!;
    const m = await seedMember();
    const productId = await seedProduct();
    const quoteId = await seedQuote(m.customerId, productId, 75_000_000);

    await expect(
      callerFor(m.userId).bindQuoteForCheckout({ quoteId, startDate: START })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/UNDERWRITING_AUTHORITY/) as unknown as string,
    });

    const [app] = await db
      .select()
      .from(underwritingApplications)
      .where(eq(underwritingApplications.applicationRef, `UW-REF-CHECKOUT-MQC-${quoteId}`));
    expect(app.status).toBe("referred");

    // Quote stays pending (honest "under review"), NO policy was created.
    const [quote] = await db
      .select()
      .from(policyQuotes)
      .where(eq(policyQuotes.id, quoteId));
    expect(quote.status).toBe("pending");
    const bound = await db
      .select({ n: sql<number>`count(*)` })
      .from(policies)
      .where(sql`${policies.metadata}::jsonb ->> 'quoteRef' = ${`MQC-${quoteId}`}`);
    expect(Number(bound[0].n)).toBe(0);
  });

  it("no approval, SI ≤ cap → canonical check refers (no score in sandbox), NO bind", async () => {
    const db = (await getDb())!;
    const m = await seedMember();
    const productId = await seedProduct();
    const quoteId = await seedQuote(m.customerId, productId, 1_000_000);

    await expect(
      callerFor(m.userId).bindQuoteForCheckout({ quoteId, startDate: START })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const [quote] = await db
      .select()
      .from(policyQuotes)
      .where(eq(policyQuotes.id, quoteId));
    expect(quote.status).toBe("pending");
    // A durable UW application row must exist (never silently dropped).
    const apps = await db
      .select()
      .from(underwritingApplications)
      .where(
        and(
          eq(underwritingApplications.customerId, m.userId),
          eq(underwritingApplications.productId, productId)
        )
      );
    expect(apps.length).toBeGreaterThanOrEqual(1);
  });

  it("foreign quote → NOT_FOUND (non-enumerating); summary ownership-scoped", async () => {
    const a = await seedMember();
    const b = await seedMember();
    const productId = await seedProduct();
    const quoteId = await seedQuote(a.customerId, productId, 1_000_000);
    await expect(
      callerFor(b.userId).bindQuoteForCheckout({ quoteId, startDate: START })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      callerFor(b.userId).checkoutSummary({ quoteId })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("W8-A item 1 — post-payment sync honesty", () => {
  it("unpaid bound policy → unpaid state, no notification; paid flip → exactly ONE confirmation", async () => {
    const db = (await getDb())!;
    const m = await seedMember();
    const productId = await seedProduct();
    const quoteId = await seedQuote(m.customerId, productId, 5_000_000);
    await db.insert(underwritingApplications).values({
      applicationRef: `UW-APP-${quoteId}`,
      customerId: m.userId,
      productId,
      sumInsured: "5000000",
      status: "approved",
      decisionAt: new Date(),
    });
    const bound = await callerFor(m.userId).bindQuoteForCheckout({
      quoteId,
      startDate: START,
    });

    // Payment NOT made → honest unpaid state, NO confirmation notification.
    const sync1 = await callerFor(m.userId).syncCheckoutStatus({ quoteId });
    expect(sync1.paymentState).toBe("unpaid");
    expect(sync1.premiumStatus).toBe("due");
    let notes = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, m.userId));
    expect(notes.filter(n => n.type === "payment_confirmation").length).toBe(0);

    // Simulate the REAL verifyPremiumPayment credit: due premium flips paid.
    await db
      .update(premiums)
      .set({ status: "paid", paidDate: new Date(), paymentRef: "PP-test-ref" })
      .where(eq(premiums.id, bound.premiumId));

    const sync2 = await callerFor(m.userId).syncCheckoutStatus({ quoteId });
    expect(sync2.paymentState).toBe("paid");
    notes = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, m.userId));
    const confirmations = notes.filter(n => n.type === "payment_confirmation");
    expect(confirmations.length).toBe(1);

    // Idempotent: a second sync does NOT double-notify.
    await callerFor(m.userId).syncCheckoutStatus({ quoteId });
    notes = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, m.userId));
    expect(notes.filter(n => n.type === "payment_confirmation").length).toBe(1);
  });
});
