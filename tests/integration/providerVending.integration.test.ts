/**
 * 2026-11-29 (DECON): the airtime-vending and bill-payment legs were
 * deleted with those routers (non-insurance verticals, decon-audit REMOVE
 * class). The mobile-money (KEEP channel) legs are UNTOUCHED — same
 * simulator, same assertions. AIRTIME_/BILL_ env keys dropped from the
 * harness in lockstep.

 * providerVending.integration.test.ts — airtime / bill-payment / mobile-money
 * unknown-outcome tests against the REAL routers (full tRPC middleware chain,
 * real DB) (F-02, THREAT_MODEL.md §F-02).
 *
 * The provider is tests/providers/vendingSimulator.ts — a PROTOCOL-FAITHFUL
 * LOCAL SIMULATOR implementing the vend/pay/cashin/cashout + status-lookup
 * wire protocol consumed by server/lib/providerDispatch.ts. It is NOT
 * evidence of provider behavior; official-sandbox verification remains an
 * open external item.
 *
 * Scenarios (per flow):
 *   (a) provider timeout BEFORE send -> operation stays pending, retry is
 *        idempotent (no duplicate row, no duplicate provider effect)
 *   (b) timeout AFTER provider accepted (drop_response) -> retry uses status
 *        lookup, resolves to success, provider saw exactly ONE dispatch
 *   (c) malformed provider reply -> loud unknown outcome, no phantom success
 *   definitive rejection -> row marked failed loudly, no success fabrication
 *   happy path -> pending FIRST, then submitted; completion only via lookup
 */
import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import { eq, count } from "drizzle-orm";
import { getDb } from "../../server/db";
import { agents, transactions } from "../../drizzle/schema";
import { VendingSimulator } from "../providers/vendingSimulator";
import {
  callerFor,
  adminUser,
  expectCounted as expect,
  expectTrpcError,
  resetAssertionCount,
  getAssertionCount,
} from "./helpers/trpc";

const FILE = "providerVending";
const AGENT_PK = 977001;
const AGENT_CODE = "AGT-PS-77001";

let sim: VendingSimulator;
const ENV_KEYS = [
  "MOBILE_MONEY_PROVIDER_URL",
  "MOBILE_MONEY_PROVIDER_API_KEY",
  "MOBILE_MONEY_PROVIDER_TIMEOUT_MS",
  "VTPASS_API_KEY",
  "RELOADLY_API_KEY",
  "BAXI_API_KEY",
] as const;
let savedEnv: Record<string, string | undefined> = {};
let refSeq = 0;
function nextRef(prefix: string): string {
  return `${prefix}-${Date.now()}-${refSeq++}`;
}

async function txByRef(ref: string) {
  const db = (await getDb())!;
  const rows = await db.select().from(transactions).where(eq(transactions.ref, ref));
  return rows[0] ?? null;
}

async function txCountByRef(ref: string): Promise<number> {
  const db = (await getDb())!;
  const [row] = await db
    .select({ c: count() })
    .from(transactions)
    .where(eq(transactions.ref, ref));
  return Number(row?.c ?? 0);
}

function meta(tx: any): Record<string, any> {
  return (tx?.metadata as Record<string, any>) ?? {};
}

describe("vending providers: unknown-outcome resolution (protocol-faithful local simulator)", () => {
  beforeAll(async () => {
    resetAssertionCount();
    sim = await VendingSimulator.start();
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    const db = (await getDb())!;
    await db
      .insert(agents)
      .values({
        id: AGENT_PK,
        agentId: AGENT_CODE,
        name: "Provider Sim Agent",
        phone: "08030000001",
        pinHash: "x".repeat(64),
        premiumReserve: "1000000.00",
        isActive: true,
        floatLocked: false,
      })
      .onConflictDoNothing();
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.MOBILE_MONEY_PROVIDER_TIMEOUT_MS = "500";
    sim.mode = "normal";
  });

  afterAll(async () => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await sim.stop();
    console.log(`[integration] ${FILE}: ${getAssertionCount()} assertions`);
  });

  // 2026-11-29 (DECON): airtime + bill-payment legs deleted with those
  // routers (decon-audit REMOVE class).

  // ── Mobile money ──────────────────────────────────────────────────────────
  it("mobile money cash-in: (b) drop-response then retry -> completed via lookup, ONE dispatch", async () => {
    process.env.MOBILE_MONEY_PROVIDER_URL = sim.baseUrl;
    sim.mode = "drop_response";
    const caller = callerFor(adminUser);
    const ref = nextRef("MMCI-DROP");
    const first = await caller.mobileMoney.cashIn({
      agentId: AGENT_PK,
      provider: "MTN MoMo",
      customerPhone: "08061234567",
      amountNGN: 3000,
      reference: ref,
    });
    expect(first.status).toBe("unknown_outcome");

    sim.mode = "normal";
    const retry = await caller.mobileMoney.cashIn({
      agentId: AGENT_PK,
      provider: "MTN MoMo",
      customerPhone: "08061234567",
      amountNGN: 3000,
      reference: ref,
    });
    expect(retry.idempotent).toBe(true);
    const tx = await txByRef(ref);
    expect(tx!.status).toBe("success");
    expect(Number(tx!.commission)).toBeCloseTo(3000 * 0.015, 2);
    expect(sim.acceptedCount(ref)).toBe(1);
    expect(await txCountByRef(ref)).toBe(1);
  });

  it("mobile money cash-out: (a) provider down -> pending, retry idempotent", async () => {
    process.env.MOBILE_MONEY_PROVIDER_URL = "http://127.0.0.1:9";
    const caller = callerFor(adminUser);
    const ref = nextRef("MMCO-DOWN");
    const first = await caller.mobileMoney.cashOut({
      agentId: AGENT_PK,
      provider: "Airtel Money",
      customerPhone: "08081234567",
      amountNGN: 4000,
      reference: ref,
    });
    expect(first.status).toBe("unknown_outcome");
    const retry = await caller.mobileMoney.cashOut({
      agentId: AGENT_PK,
      provider: "Airtel Money",
      customerPhone: "08081234567",
      amountNGN: 4000,
      reference: ref,
    });
    expect(retry.idempotent).toBe(true);
    expect(await txCountByRef(ref)).toBe(1);
    const tx = await txByRef(ref);
    expect(tx!.status).toBe("pending");
  });

  it("mobile money: definitive rejection -> loud PRECONDITION_FAILED, row failed", async () => {
    process.env.MOBILE_MONEY_PROVIDER_URL = sim.baseUrl;
    sim.mode = "reject";
    const caller = callerFor(adminUser);
    const ref = nextRef("MM-REJ");
    await expectTrpcError(
      caller.mobileMoney.cashOut({
        agentId: AGENT_PK,
        provider: "9PSB",
        customerPhone: "08091234567",
        amountNGN: 1000,
        reference: ref,
      }),
      "PRECONDITION_FAILED"
    );
    const tx = await txByRef(ref);
    expect(tx!.status).toBe("failed");
  });
});
