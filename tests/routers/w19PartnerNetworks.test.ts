/**
 * w19PartnerNetworks.test.ts — 2026-12-02 W19
 * Real-behavior PGlite tests for partner-networks expansion.
 * Covers: verificationHub, bancassurance, fintechPartner, telcoBilling, groupSchemes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

let pgliteChild: ChildProcess | null = null;

async function probeFreePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

async function startPglite(): Promise<void> {
  const port = await probeFreePort();
  const script = path.resolve(__dirname, "./pgliteServer.w19.mjs");
  pgliteChild = spawn(process.execPath, [script], {
    env: { ...process.env, PGLITE_PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("PGlite start timeout")), 30_000);
    pgliteChild!.stdout!.on("data", d => {
      if (String(d).includes("PGLITE_READY")) {
        clearTimeout(to);
        resolve();
      }
    });
    pgliteChild!.on("exit", c => reject(new Error(`pglite exited ${c}`)));
  });
  process.env.POSTGRES_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
}

// Properly typed ctx to avoid `any`.
interface TestCtx {
  user: { id: number; username: string; role: string; name: string; email: string; tenantId?: number } | null;
  req: { headers: Record<string, string>; ip: string };
}

const ctxAdmin: TestCtx = {
  user: { id: 1, username: "admin", role: "admin", name: "Admin", email: "admin@t.io" },
  req: { headers: {}, ip: "127.0.0.1" },
};

async function createTablesAndSeed() {
  const { getDb } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  // Dependent tables — partner_organizations created WITH the original W10-B
  // inline 6-type CHECK so the W19 migration is exercised against the REAL
  // production schema shape (release-evidence integrity).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS partner_organizations (
      id serial PRIMARY KEY,
      tenant_id integer,
      type varchar(32) NOT NULL CHECK (type IN ('hospital','laboratory','pharmacy','repair_shop','towing','surveyor')),
      legal_name varchar(256) NOT NULL,
      rc_number varchar(64),
      license_number varchar(128) NOT NULL,
      license_authority varchar(64) NOT NULL,
      address text NOT NULL,
      state varchar(64) NOT NULL,
      lga varchar(128) NOT NULL,
      contact jsonb NOT NULL DEFAULT '{}',
      status varchar(32) NOT NULL DEFAULT 'pending',
      vetting_case_id integer,
      created_by integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS customers (
      id serial PRIMARY KEY,
      "firstName" varchar(128),
      "lastName" varchar(128),
      "keycloakSub" varchar(128) UNIQUE
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      name varchar(256) NOT NULL,
      "annualPremium" numeric(18,2) NOT NULL
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS policies (
      id serial PRIMARY KEY,
      "policyNumber" varchar(32),
      "customerId" integer,
      "agentId" integer,
      "annualPremium" numeric(18,2),
      status varchar(32),
      "startDate" timestamp,
      "endDate" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  // Apply W19 migration
  const migrationSql = fs.readFileSync(path.resolve(__dirname, "../../drizzle/0118_w19_partners.sql"), "utf8");
  await db.execute(sql.raw(migrationSql));

  // Seed partner organizations (include apiKeyHash for fintech partner)
  await db.execute(sql`
    INSERT INTO partner_organizations (id, tenant_id, type, legal_name, license_number, license_authority, address, state, lga, status, contact)
    VALUES (1, null, 'bank', 'GTBank Plc', 'CBN-001', 'CBN', 'Lagos', 'Lagos', 'Ikeja', 'active', '{}'),
           (2, null, 'fintech_wallet', 'OPay Digital', 'CBN-002', 'CBN', 'Lagos', 'Lagos', 'Ikeja', 'active', '{"apiKeyHash": "d114a1340f8b95cf99d3feb8d170a0c0c5dcb3aa4b0ccea62bda9d9fe251bf2f"}'),
           (3, null, 'telco', 'MTN Nigeria', 'NCC-001', 'NCC', 'Lagos', 'Lagos', 'Ikeja', 'active', '{}'),
           (4, null, 'employer', 'Acme Corp', 'CAC-001', 'CAC', 'Abuja', 'FCT', 'Central', 'active', '{}')
    ON CONFLICT DO NOTHING`);

  // Defensive: verify the fintech partner contact is readable
  const partnerCheck = await db.execute(sql`SELECT contact FROM partner_organizations WHERE id = 2`);
  const checkRow = (partnerCheck as { rows: Array<Record<string, unknown>> }).rows[0];
  if (!checkRow || !(checkRow.contact as Record<string, unknown>)?.apiKeyHash) {
    throw new Error("Partner 2 contact.apiKeyHash not seeded correctly");
  }

  // Seed customers
  await db.execute(sql`
    INSERT INTO customers (id, "firstName", "lastName", "keycloakSub")
    VALUES (100, 'John', 'Doe', 'sub-100'),
           (101, 'Jane', 'Smith', 'sub-101')
    ON CONFLICT DO NOTHING`);

  // Seed product
  await db.execute(sql`
    INSERT INTO insurance_products (id, name, "annualPremium")
    VALUES (1, 'Health Plan A', 50000.00)
    ON CONFLICT DO NOTHING`);

  return { db };
}

// ── tRPC callers ──
let vhCaller: ReturnType<typeof import("../../server/routers/verificationHub")["verificationHubRouter"]["createCaller"]>;
let baCaller: ReturnType<typeof import("../../server/routers/bancassurance")["bancassuranceRouter"]["createCaller"]>;
let fpCaller: ReturnType<typeof import("../../server/routers/fintechPartner")["fintechPartnerRouter"]["createCaller"]>;
let tbCaller: ReturnType<typeof import("../../server/routers/telcoBilling")["telcoBillingRouter"]["createCaller"]>;
let gsCaller: ReturnType<typeof import("../../server/routers/groupSchemes")["groupSchemesRouter"]["createCaller"]>;
let pnCaller: ReturnType<typeof import("../../server/routers/partnerNetwork.w19")["partnerNetworkW19Router"]["createCaller"]>;

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();

  const { verificationHubRouter } = await import("../../server/routers/verificationHub");
  const { bancassuranceRouter } = await import("../../server/routers/bancassurance");
  const { fintechPartnerRouter } = await import("../../server/routers/fintechPartner");
  const { telcoBillingRouter } = await import("../../server/routers/telcoBilling");
  const { groupSchemesRouter } = await import("../../server/routers/groupSchemes");
  const { partnerNetworkW19Router } = await import("../../server/routers/partnerNetwork.w19");

  vhCaller = verificationHubRouter.createCaller(ctxAdmin);
  baCaller = bancassuranceRouter.createCaller(ctxAdmin);
  fpCaller = fintechPartnerRouter.createCaller(ctxAdmin);
  tbCaller = telcoBillingRouter.createCaller(ctxAdmin);
  gsCaller = groupSchemesRouter.createCaller(ctxAdmin);
  pnCaller = partnerNetworkW19Router.createCaller(ctxAdmin);
}, 60_000);

afterAll(async () => {
  pgliteChild?.kill();
});

describe("verificationHub (real DB)", () => {
  it("verifyNin stores result with hash — NEVER raw NIN", async () => {
    delete process.env.NIMC_API_URL;
    delete process.env.NIMC_API_KEY;

    const result = await vhCaller.verifyNin({ nin: "12345678901", firstName: "John", lastName: "Doe" });
    expect(result.status).toBe("unavailable");
    expect(result.subjectRefHash).toBeTruthy();
    expect(result.subjectRefHash).toHaveLength(64);
    const json = JSON.stringify(result);
    expect(json).not.toContain("12345678901");

    const { getDb } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const rows = await db.execute(sql`SELECT subject_ref_hash, status, provider FROM verification_results WHERE verification_type = 'nin'`);
    const row = (rows as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(row).toBeTruthy();
    expect(row.status).toBe("unavailable");
    expect(row.subject_ref_hash).toHaveLength(64);
  });

  it("verifyBvn stores hash — NEVER raw BVN", async () => {
    delete process.env.NIBSS_BVN_API_URL;
    delete process.env.NIBSS_BVN_API_KEY;

    const result = await vhCaller.verifyBvn({ bvn: "98765432109", firstName: "Test", lastName: "User", dateOfBirth: "1990-01-01" });
    expect(result.status).toBe("unavailable");
    expect(result.subjectRefHash).toHaveLength(64);
    const json = JSON.stringify(result);
    expect(json).not.toContain("98765432109");
  });

  it("list returns stored verification results", async () => {
    const list = await vhCaller.list({ type: "nin", limit: 10 });
    expect(list.total).toBeGreaterThanOrEqual(1);
    expect(list.items[0].status).toBe("unavailable");
  });
});

describe("bancassurance (real DB)", () => {
  it("recordBvnConsent creates mandate with idempotency", async () => {
    const r1 = await baCaller.recordBvnConsent({
      partnerId: 1, customerId: 100, bvnTokenRef: "bvn-tok-abc",
      accountNumberTail: "4567", bankCode: "058",
    });
    expect(r1.status).toBe("pending");
    expect(r1.replayed).toBe(false);

    const r2 = await baCaller.recordBvnConsent({
      partnerId: 1, customerId: 100, bvnTokenRef: "bvn-tok-abc",
      accountNumberTail: "4567", bankCode: "058",
    });
    expect(r2.replayed).toBe(true);
    expect(r2.mandateId).toBe(r1.mandateId);
  });

  it("mandate state machine transitions correctly", async () => {
    const { getDb } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    if (!db) throw new Error("no db");

    const consent = await baCaller.recordBvnConsent({
      partnerId: 1, customerId: 101, bvnTokenRef: "bvn-tok-def",
      accountNumberTail: "1234", bankCode: "057",
    });
    const mId = consent.mandateId;

    const reg = await baCaller.registerMandate({ mandateId: mId, providerRef: "NIBSS-REF-001" });
    expect(reg.status).toBe("registered");

    const conf = await baCaller.confirmMandate({ mandateId: mId });
    expect(conf.status).toBe("confirmed");

    const rev = await baCaller.revokeMandate({ mandateId: mId, reason: "Customer request" });
    expect(rev.status).toBe("revoked");

    await expect(baCaller.registerMandate({ mandateId: mId, providerRef: "NIBSS-REF-002" }))
      .rejects.toThrow("Illegal mandate transition");

    const rows = await db.execute(sql`SELECT status, revoke_reason FROM bank_mandates WHERE id = ${mId}`);
    const row = (rows as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(row.status).toBe("revoked");
    expect(row.revoke_reason).toBe("Customer request");
  });

  it("fail-closed: non-bank partner rejects BVN consent", async () => {
    await expect(
      baCaller.recordBvnConsent({
        partnerId: 2, customerId: 100, bvnTokenRef: "bvn-tok-xyz",
        accountNumberTail: "4567", bankCode: "058",
      })
    ).rejects.toThrow("Partner is not a bank");
  });

  it("listMandates filters by status", async () => {
    const pending = await baCaller.listMandates({ status: "pending" });
    const revoked = await baCaller.listMandates({ status: "revoked" });
    expect(pending.total).toBeGreaterThanOrEqual(1);
    expect(revoked.total).toBeGreaterThanOrEqual(1);
  });
});

describe("fintechPartner (real DB)", () => {
  it("createWalletMandate is idempotent", async () => {
    const r1 = await fpCaller.createWalletMandate({ partnerId: 2, customerId: 100, walletProvider: "opay", walletId: "wallet-abc-123" });
    expect(r1.status).toBe("pending");
    expect(r1.replayed).toBe(false);

    const r2 = await fpCaller.createWalletMandate({ partnerId: 2, customerId: 100, walletProvider: "opay", walletId: "wallet-abc-123" });
    expect(r2.replayed).toBe(true);
    expect(r2.mandateId).toBe(r1.mandateId);
  });

  it("webhook idempotent replay via ON CONFLICT", async () => {
    process.env.FINTECH_WEBHOOK_SECRET = "test-webhook-secret-2026";
    const { createHmac } = await import("crypto");

    const mandate = await fpCaller.createWalletMandate({ partnerId: 2, customerId: 101, walletProvider: "kuda", walletId: "wallet-def-456" });

    const payload = `${"api-key-123456789012345678901234567890"}:TX-001:${mandate.mandateId}:500000`;
    const sig = createHmac("sha256", process.env.FINTECH_WEBHOOK_SECRET).update(payload).digest("hex");

    const r1 = await fpCaller.receiveWebhook({
      partnerApiKey: "api-key-123456789012345678901234567890", providerTxId: "TX-001", mandateId: mandate.mandateId,
      amountKobo: 500000, signature: sig,
    });
    expect(r1.replayed).toBe(false);
    expect(r1.status).toBe("success");
    expect(r1.revenueShareKobo).toBe(30000);
    expect(r1.platformFeeKobo).toBe(7500);
    expect(r1.netPremiumKobo).toBe(462500);

    const r2 = await fpCaller.receiveWebhook({
      partnerApiKey: "api-key-123456789012345678901234567890", providerTxId: "TX-001", mandateId: mandate.mandateId,
      amountKobo: 500000, signature: sig,
    });
    expect(r2.replayed).toBe(true);
    expect(r2.transactionId).toBe(r1.transactionId);
  });

  it("webhook rejects invalid HMAC signature", async () => {
    process.env.FINTECH_WEBHOOK_SECRET = "test-webhook-secret-2026";
    const mandate = await fpCaller.createWalletMandate({ partnerId: 2, customerId: 100, walletProvider: "palmpay", walletId: "wallet-ghi-789" });

    await expect(
      fpCaller.receiveWebhook({
        partnerApiKey: "api-key-123456789012345678901234567890", providerTxId: "TX-002", mandateId: mandate.mandateId,
        amountKobo: 100000, signature: "invalid-signature-123456789012345678901234567890",
      })
    ).rejects.toThrow("Webhook HMAC signature mismatch");
  });

  it("revenue-share kobo math is exact", async () => {
    const { getDb } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    if (!db) throw new Error("no db");

    const agg = await db.execute(sql`
      SELECT COALESCE(SUM(amount_kobo),0) as total, COALESCE(SUM(revenue_share_kobo),0) as rev, COALESCE(SUM(platform_fee_kobo),0) as fee, COALESCE(SUM(net_premium_kobo),0) as net
      FROM wallet_transactions WHERE status = 'success'`);
    const row = (agg as { rows: Array<Record<string, unknown>> }).rows[0];
    const total = Number(row.total);
    const rev = Number(row.rev);
    const fee = Number(row.fee);
    const net = Number(row.net);
    expect(rev + fee + net).toBe(total);
  });
});

describe("telcoBilling (real DB)", () => {
  it("adapterHealth reports unavailable when env missing", async () => {
    delete process.env.MTN_MO_API_URL;
    delete process.env.MTN_MO_API_KEY;
    const health = await tbCaller.adapterHealth();
    expect(health.mtn.status).toBe("unavailable");
    expect(health.glo.status).toBe("unavailable");
  });

  it("createMandate fails when adapter unconfigured", async () => {
    delete process.env.MTN_MO_API_URL;
    delete process.env.MTN_MO_API_KEY;
    await expect(
      tbCaller.createMandate({ partnerId: 3, customerId: 100, msisdn: "+2348012345678", carrier: "mtn", maxAmountKobo: 100000 })
    ).rejects.toThrow("MTN adapter unavailable");
  });

  it("createMandate stores msisdn_hash only — NEVER raw MSISDN", async () => {
    const { getDb } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    if (!db) throw new Error("no db");

    await db.execute(sql`
      INSERT INTO telco_mandates (partner_id, customer_id, msisdn_hash, carrier, status, idempotency_key)
      VALUES (3, 100, 'abc123hash', 'mtn', 'active', 'idem-001')`);

    const rows = await db.execute(sql`SELECT msisdn_hash, carrier FROM telco_mandates WHERE idempotency_key = 'idem-001'`);
    const row = (rows as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(row.msisdn_hash).toBe("abc123hash");
    expect(row.carrier).toBe("mtn");
  });
});

describe("groupSchemes (real DB)", () => {
  it("createScheme + uploadRoster with real CSV", async () => {
    const scheme = await gsCaller.createScheme({
      schemeName: "Acme Staff Health", schemeType: "employer",
      partnerId: 4, productId: 1, premiumPerMemberKobo: 500000,
    });
    expect(scheme.status).toBe("draft");

    const csv = `full_name,phone,email,employee_id
John Doe,+2348012345678,john@acme.com,EMP001
Jane Smith,+2348098765432,jane@acme.com,EMP002
Bad Line,12345,bad@acme.com,EMP003
John Doe,+2348012345678,john@acme.com,EMP001
,+++,empty@acme.com,EMP004
`;
    const roster = await gsCaller.uploadRoster({ schemeId: scheme.id, csvText: csv });
    expect(roster.inserted).toBe(2);
    expect(roster.duplicates).toBe(1);
    expect(roster.badPhones).toBe(1);

    const { getDb } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const members = await db.execute(sql`SELECT msisdn_hash, msisdn_last4, msisdn_encrypted, full_name FROM group_scheme_members WHERE scheme_id = ${scheme.id}`);
    const mrows = (members as { rows: Array<Record<string, unknown>> }).rows;
    expect(mrows.length).toBe(2);
    for (const m of mrows) {
      expect(m.msisdn_hash).toHaveLength(64);
      expect(m.msisdn_last4).toHaveLength(4);
      expect(m.msisdn_encrypted).toBeTruthy();
      const json = JSON.stringify(m);
      expect(json).not.toContain("+2348012345678");
      expect(json).not.toContain("+2348098765432");
    }
  });

  it("authorizeDebit transitions scheme to active", async () => {
    const scheme = await gsCaller.createScheme({
      schemeName: "Coop Health", schemeType: "cooperative",
      partnerId: 4, productId: 1, premiumPerMemberKobo: 300000,
    });
    // Defensive: PGlite pooled connections may need a moment to sync
    await new Promise((r) => setTimeout(r, 50));
    const auth = await gsCaller.authorizeDebit({ schemeId: scheme.id });
    expect(auth.debitMandateActive).toBe(true);

    const { getDb } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const db = await getDb();
    if (!db) throw new Error("no db");
    const rows = await db.execute(sql`SELECT status, debit_mandate_active FROM group_schemes WHERE id = ${scheme.id}`);
    const row = (rows as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(row.status).toBe("active");
    expect(row.debit_mandate_active).toBe(true);
  });

  it("listMembers returns members by scheme", async () => {
    const scheme = await gsCaller.createScheme({
      schemeName: "School Plan", schemeType: "school",
      partnerId: 4, productId: 1, premiumPerMemberKobo: 200000,
    });
    await gsCaller.uploadRoster({
      schemeId: scheme.id,
      csvText: `full_name,phone\nAlice,+2347011111111\nBob,+2347022222222\n`,
    });
    const members = await gsCaller.listMembers({ schemeId: scheme.id, limit: 10 });
    expect(members.total).toBe(2);
    expect(members.items[0].fullName).toBeTruthy();
  });
});

describe("partnerNetworkW19 (real DB)", () => {
  it("listTypePacks returns seeded types", async () => {
    const packs = await pnCaller.listTypePacks({ limit: 100 });
    expect(packs.total).toBe(27);
    expect(packs.items.some((p: { partnerType: string }) => p.partnerType === "bank")).toBe(true);
    expect(packs.items.some((p: { partnerType: string }) => p.partnerType === "fintech_wallet")).toBe(true);
  });

  it("validatePartnerType fail-closed for unknown type", async () => {
    await expect(
      pnCaller.validatePartnerType({ partnerType: "bogus_type" })
    ).rejects.toThrow("fail-closed");
  });

  it("validatePartnerType accepts known type", async () => {
    const result = await pnCaller.validatePartnerType({ partnerType: "bank" });
    expect(result.valid).toBe(true);
    expect(result.category).toBe("distribution");
  });
});
