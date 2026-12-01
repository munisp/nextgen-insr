/**
 * W7-C items 2/3/4 — event-based KYC revalidation sweep, KYB stakeholder
 * provisioning, and T-W7A-2 expiry-reminder dedup. REAL PGlite database
 * (globalSetup), REAL mini-Redis, REAL mini-Compliance screening boundary
 * (globalSetup provides COMPLIANCE_API_URL + OFAC_SDN_URL with a /__control
 * admin API). The ONLY additional double is the enhanced-kyc-kyb HTTP
 * boundary for stakeholder provisioning. No production-path mocks.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq, sql } from "drizzle-orm";

import { getDb } from "../../server/db";
import {
  customers,
  kycReminderLog,
  kycRevalidationTracker,
  kycSessions,
  kybStakeholders,
  notifications,
  users,
} from "../../drizzle/schema";
import { runKycRevalidationSweep } from "../../server/lib/kycRevalidation";
import { runKycExpiryCheck } from "../../server/cron/kycExpiryCheck";
import { provisionKybStakeholders } from "../../server/lib/stakeholderProvisioning";

const COMPLIANCE_URL = () => process.env.COMPLIANCE_API_URL as string;

async function complianceControl(body: Record<string, unknown>) {
  const res = await fetch(`${COMPLIANCE_URL()}/__control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBeLessThan(300);
}

// ── seed helpers ─────────────────────────────────────────────────────────────

let seq = 900000;
async function seedMember(name: string) {
  const db = (await getDb())!;
  const id = ++seq;
  await db.insert(users).values({
    id,
    keycloakSub: String(id),
    email: `w7c-${id}@example.test`,
    role: "user",
  });
  const [customer] = await db
    .insert(customers)
    .values({
      keycloakSub: String(id),
      firstName: name.split(" ")[0],
      lastName: name.split(" ").slice(1).join(" ") || "Person",
      phone: `+2349000${id}`,
      status: "active",
    })
    .returning({ id: customers.id });
  return { userId: id, customerId: customer.id, name };
}

// The session's updatedAt is FRESH by default so the sweep's PII detector
// (customers.updatedAt > session.updatedAt) does not fire; the PII test
// backdates the session explicitly.
// 2026-12-01 (W7-C CI fix1): anchor the timestamps to the CUSTOMER row's
// updatedAt, not the JS clock. In CI the customer row's default now() comes
// from the postgres container clock while Date.now() is the test-process
// clock — a few ms of skew made customers.updatedAt > session.updatedAt, so
// the PII leg fired on a freshly verified session and regressed it to
// pending BEFORE the re-screen leg could select it (CI-measured at r3:
// piiChangesRegressed=1, screeningDeferred=0). Anchoring makes "no PII
// change since verification" deterministic in both environments.
async function seedVerifiedSession(customerId: number, daysOld = 0) {
  const db = (await getDb())!;
  const [cust] = await db
    .select({ updatedAt: customers.updatedAt })
    .from(customers)
    .where(eq(customers.id, customerId));
  const anchor = (cust?.updatedAt ?? new Date()).getTime();
  const old = new Date(anchor + 1000 - daysOld * 86_400_000);
  const [s] = await db
    .insert(kycSessions)
    .values({
      customerId,
      type: "member",
      status: "verified",
      createdAt: old,
      updatedAt: old,
    })
    .returning({ id: kycSessions.id });
  return s.id;
}

// ── A/B: revalidation sweep ──────────────────────────────────────────────────

describe("W7-C item 2 — event-based KYC revalidation sweep", () => {
  it("PII change on a verified session regresses it to pending — idempotently", async () => {
    const db = (await getDb())!;
    const m = await seedMember("Pii Changer");
    const sessionId = await seedVerifiedSession(m.customerId, 30); // backdated: customer bump will be newer

    // PII change: customer row updated AFTER the session's last touch.
    await db
      .update(customers)
      .set({ firstName: "PiiChanged", updatedAt: new Date() })
      .where(eq(customers.id, m.customerId));

    const first = await runKycRevalidationSweep();
    expect(first.piiChangesRegressed).toBeGreaterThanOrEqual(1);
    const [s1] = await db
      .select({ status: kycSessions.status })
      .from(kycSessions)
      .where(eq(kycSessions.id, sessionId));
    expect(s1.status).toBe("pending");

    // Notification emitted for the member.
    const notes = await db
      .select({ type: notifications.type })
      .from(notifications)
      .where(eq(notifications.userId, m.userId));
    expect(notes.some(n => n.type === "kyc_reverification_required")).toBe(true);

    // Second run on the SAME watermark → NOT regressed again (idempotent).
    const second = await runKycRevalidationSweep();
    expect(second.piiChangesRegressed).toBe(0);
  });

  it("sanctions re-screen: clean pass advances watermark; HIT → manual_review; outage defers", async () => {
    const db = (await getDb())!;
    await complianceControl({ action: "clear" });
    await complianceControl({ action: "mode", mode: "ok" });

    // 1. Clean member passes; watermark advances.
    const clean = await seedMember("Clean Person");
    const cleanSession = await seedVerifiedSession(clean.customerId);
    const r1 = await runKycRevalidationSweep();
    expect(r1.screeningDeferred).toBe(0);
    const [t1] = await db
      .select()
      .from(kycRevalidationTracker)
      .where(eq(kycRevalidationTracker.sessionId, cleanSession));
    expect(t1?.lastScreenedAt).toBeTruthy();
    const [sClean] = await db
      .select({ status: kycSessions.status })
      .from(kycSessions)
      .where(eq(kycSessions.id, cleanSession));
    expect(sClean.status).toBe("verified");

    // 2. Watchlisted member → manual_review + notification.
    const listed = await seedMember("Listed Villain");
    const listedSession = await seedVerifiedSession(listed.customerId);
    await complianceControl({ action: "add", name: "Listed Villain" });
    const r2 = await runKycRevalidationSweep();
    expect(r2.screeningHits).toBeGreaterThanOrEqual(1);
    const [sHit] = await db
      .select({ status: kycSessions.status, rejectionReason: kycSessions.rejectionReason })
      .from(kycSessions)
      .where(eq(kycSessions.id, listedSession));
    expect(sHit.status).toBe("manual_review");
    expect(sHit.rejectionReason).toMatch(/re-screening hit/i);

    // 3. Screening source DOWN → deferred, watermark NOT advanced (retry
    //    next run — never silently treated as screened).
    const deferred = await seedMember("Deferred Person");
    const deferredSession = await seedVerifiedSession(deferred.customerId);
    await complianceControl({ action: "clear" });
    await complianceControl({ action: "mode", mode: "down" });
    const r3 = await runKycRevalidationSweep();
    expect(r3.screeningDeferred).toBeGreaterThanOrEqual(1);
    const [t3] = await db
      .select()
      .from(kycRevalidationTracker)
      .where(eq(kycRevalidationTracker.sessionId, deferredSession));
    expect(t3).toBeUndefined();
    const [sDef] = await db
      .select({ status: kycSessions.status })
      .from(kycSessions)
      .where(eq(kycSessions.id, deferredSession));
    expect(sDef.status).toBe("verified"); // not flagged on an outage
    await complianceControl({ action: "mode", mode: "ok" });
  });
});

// ── item 4: T-W7A-2 expiry reminder dedup ────────────────────────────────────

describe("W7-C item 4 — T-W7A-2 expiry reminder same-day dedup", () => {
  it("a threshold reminder is sent at most once per session per threshold", async () => {
    const db = (await getDb())!;
    const m = await seedMember("Reminder Person");
    const in7d = new Date(Date.now() + 6.5 * 86_400_000); // inside the 7-day window
    const [s] = await db
      .insert(kycSessions)
      .values({
        customerId: m.customerId,
        type: "member",
        status: "verified",
        expiresAt: in7d,
      })
      .returning({ id: kycSessions.id });

    const before = await db
      .select({ n: sql<number>`count(*)` })
      .from(notifications)
      .where(eq(notifications.userId, m.userId));

    await runKycExpiryCheck();
    await runKycExpiryCheck(); // same-day re-run

    const after = await db
      .select({ n: sql<number>`count(*)` })
      .from(notifications)
      .where(eq(notifications.userId, m.userId));
    expect(Number(after[0].n) - Number(before[0].n)).toBe(1); // exactly ONE reminder

    const claims = await db
      .select()
      .from(kycReminderLog)
      .where(eq(kycReminderLog.sessionId, s.id));
    expect(claims.length).toBe(1);
    expect(claims[0].thresholdDays).toBe(7);
  });
});

// ── item 3: KYB stakeholder provisioning ─────────────────────────────────────

describe("W7-C item 3 — KYB stakeholder provisioning", () => {
  let kybWire: http.Server;
  let kybWireHandler: (path: string) => { status: number; json?: unknown };

  beforeAll(async () => {
    kybWireHandler = () => ({ status: 500 });
    kybWire = http.createServer((req, res) => {
      const out = kybWireHandler(req.url ?? "");
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.json ?? {}));
    });
    await new Promise<void>(r => kybWire.listen(0, "127.0.0.1", r));
    const port = (kybWire.address() as AddressInfo).port;
    process.env.ENHANCED_KYC_URL = `http://127.0.0.1:${port}`;
    process.env.ENHANCED_KYC_API_KEY = "w7c-test-kyb-key-0123456";
  });

  afterAll(() => kybWire?.close());

  const BIZ = "biz-w7c-001";
  const kybPayload = {
    entity_type: "business",
    customer_id: BIZ,
    company_name: "W7C Test Corp",
    status: "verified",
    directors: [
      { name: "Director Clear", id_number: "11111111111" },
      { name: "Director Listed", id_number: "22222222222" },
      { name: "Director NoId" },
    ],
  };

  it("provisions directors idempotently, screens fail-closed", async () => {
    const db = (await getDb())!;
    await complianceControl({ action: "clear" });
    await complianceControl({ action: "mode", mode: "ok" });
    await complianceControl({ action: "add", name: "Director Listed" });
    kybWireHandler = () => ({ status: 200, json: kybPayload });

    const first = await provisionKybStakeholders(BIZ);
    expect(first.directorsSeen).toBe(3);
    expect(first.provisioned).toBe(3);
    expect(first.flagged).toBe(1);

    const rows = await db
      .select()
      .from(kybStakeholders)
      .where(eq(kybStakeholders.businessId, BIZ));
    expect(rows.length).toBe(3);
    const listed = rows.find(r => r.idNumber === "22222222222");
    expect(listed?.screeningStatus).toBe("manual_review");
    const clear = rows.find(r => r.idNumber === "11111111111");
    expect(clear?.screeningStatus).toBe("clear");
    const noId = rows.find(r => r.name === "Director NoId");
    expect(noId?.idNumber).toBe("name:director noid"); // never blank

    // Re-run: idempotent — no duplicates, decided rows keep their status.
    const second = await provisionKybStakeholders(BIZ);
    expect(second.provisioned).toBe(3);
    const rows2 = await db
      .select()
      .from(kybStakeholders)
      .where(eq(kybStakeholders.businessId, BIZ));
    expect(rows2.length).toBe(3);
  });

  it("screening outage leaves NEW stakeholders pending and never downgrades decided rows", async () => {
    const db = (await getDb())!;
    await complianceControl({ action: "mode", mode: "down" });
    const r = await provisionKybStakeholders(BIZ);
    expect(r.pending).toBe(3);
    const rows = await db
      .select()
      .from(kybStakeholders)
      .where(eq(kybStakeholders.businessId, BIZ));
    // The previously-decided rows were NOT downgraded by the outage re-run.
    expect(rows.find(x => x.idNumber === "22222222222")?.screeningStatus).toBe("manual_review");
    expect(rows.find(x => x.idNumber === "11111111111")?.screeningStatus).toBe("clear");
    await complianceControl({ action: "mode", mode: "ok" });
  });

  it("unconfigured KYB service → PRECONDITION_FAILED (fail-closed)", async () => {
    const savedUrl = process.env.ENHANCED_KYC_URL;
    const savedKey = process.env.ENHANCED_KYC_API_KEY;
    delete process.env.ENHANCED_KYC_URL;
    delete process.env.ENHANCED_KYC_API_KEY;
    delete process.env.KYB_ENGINE_URL;
    await expect(provisionKybStakeholders("biz-x")).rejects.toThrowError(
      /not configured/i
    );
    process.env.ENHANCED_KYC_URL = savedUrl;
    process.env.ENHANCED_KYC_API_KEY = savedKey;
  });
});
