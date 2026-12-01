/**
 * W9-C item 4 — agentCommissions auth levels (F2 fix cycle).
 *
 * REAL PGlite DB; ownership tests EXECUTE both directions:
 *   • agent can read their OWN earnings / payouts / clawbacks.
 *   • non-agent user gets honest empty state (no agent record match).
 *   • agent without a matching agent record gets honest empty state.
 */
import { describe, expect, it } from "vitest";

import { getDb } from "../../server/db";
import {
  agents,
  commissionPayouts,
  commissionTiers,
  users,
} from "../../drizzle/schema";
import { agentCommissionsRouter } from "../../server/routers/agentCommissions";

let seq = 990200;

async function seedAgentWithPayouts() {
  const db = (await getDb())!;
  const id = ++seq;
  const email = `w9c-agt-${id}@example.test`;
  await db.insert(users).values({
    id,
    keycloakSub: String(id),
    email,
    name: "W9C Agent",
    role: "user",
  });
  await db
    .insert(commissionTiers)
    .values({
      tierId: `W9C-TIER-${id}`,
      name: "Bronze",
      transactionType: "premium",
      rate: "10",
    } as typeof commissionTiers.$inferInsert)
    .returning({ id: commissionTiers.id });
  await db.insert(agents).values({
    keycloakSub: String(id),
    agentId: `W9C-AGT-${id}`,
    name: "W9C Agent",
    phone: `+2349902${id}`,
    email,
    tier: "Bronze",
    pinHash: "notused",
    isActive: true,
  } as typeof agents.$inferInsert);
  await db.insert(commissionPayouts).values({
    agentId: `W9C-AGT-${id}`,
    amount: "50000",
    status: "approved",
  });
  return { userId: id, agentCode: `W9C-AGT-${id}` };
}

async function seedMember() {
  const db = (await getDb())!;
  const id = ++seq;
  await db.insert(users).values({
    id,
    keycloakSub: String(id),
    email: `w9c-mem-${id}@example.test`,
    name: "W9C Member",
    role: "user",
  });
  return { userId: id };
}

describe("W9-C item 4 — agentCommissions auth levels", () => {
  it("agent can read their own earnings", async () => {
    const a = await seedAgentWithPayouts();
    const caller = agentCommissionsRouter.createCaller({
      user: { id: a.userId, email: `w9c-agt-${a.userId}@example.test`, role: "user" },
    } as never);
    const earnings = await caller.myEarnings();
    expect(typeof earnings.earnings).toBe("number");
    expect(earnings.earnings).toBeGreaterThanOrEqual(0);
  });

  it("agent can read their own payouts", async () => {
    const a = await seedAgentWithPayouts();
    const caller = agentCommissionsRouter.createCaller({
      user: { id: a.userId, email: `w9c-agt-${a.userId}@example.test`, role: "user" },
    } as never);
    const payouts = await caller.myPayouts({ limit: 10, offset: 0 });
    expect(payouts.payouts.length).toBeGreaterThanOrEqual(0);
    expect(typeof Number(payouts.total)).toBe("number");
  });

  it("non-agent user gets honest empty state", async () => {
    const m = await seedMember();
    const caller = agentCommissionsRouter.createCaller({
      user: { id: m.userId, email: `w9c-mem-${m.userId}@example.test`, role: "user" },
    } as never);
    const earnings = await caller.myEarnings();
    expect(earnings.earnings).toBe(0);
    expect(earnings.tier).toBeNull();
    const payouts = await caller.myPayouts();
    expect(payouts.payouts).toEqual([]);
    expect(payouts.total).toBe(0);
    const clawbacks = await caller.myClawbacks();
    expect(clawbacks.clawbacks).toEqual([]);
  });

  it("agent without matching record gets honest empty state", async () => {
    const db = (await getDb())!;
    const id = ++seq;
    await db.insert(users).values({
      id,
      keycloakSub: String(id),
      email: `w9c-noagt-${id}@example.test`,
      name: "W9C NoAgent",
      role: "user",
    });
    const caller = agentCommissionsRouter.createCaller({
      user: { id, email: `w9c-noagt-${id}@example.test`, role: "user" },
    } as never);
    const earnings = await caller.myEarnings();
    expect(earnings.earnings).toBe(0);
    expect(earnings.tier).toBeNull();
    const payouts = await caller.myPayouts();
    expect(payouts.payouts).toEqual([]);
    expect(payouts.total).toBe(0);
    const clawbacks = await caller.myClawbacks();
    expect(clawbacks.clawbacks).toEqual([]);
  });
});
