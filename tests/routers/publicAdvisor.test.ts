/**
 * publicAdvisor.test.ts — W16 PUBLIC LLM ADVISOR acceptance tests (2026-12-02 W16)
 *
 * Covers:
 *   1. estimate matches a known seed rate from the real ratingEngine.
 *   2. 11th hourly advise → TOO_MANY_REQUESTS.
 *   3. Redis-down → advise UNAVAILABLE but estimate works.
 *   4. Redis partial-result → fail-closed (deny).
 *   5. captureLead validation (bad phone, consent=false rejected, honeypot).
 *   6. LLM-down (dead port via env) → UNAVAILABLE.
 *   7. Spoofed rotating X-Forwarded-For → still rate-limited (rightmost hop honored).
 *
 * NO mock LLM returning fake advice on production paths.
 * createCaller is UNPREFIXED (direct router.createCaller).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi, beforeEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { publicAdvisorRouter } from "../../server/routers/publicAdvisor";
import type { TrpcContext } from "../../server/_core/context";
import { getRedisClient } from "../../server/lib/redisClient";

// ── Helpers ─────────────────────────────────────────────────────────────────
function ctxFor(opts: { ip?: string; socketIp?: string; xf?: string } = {}): TrpcContext {
  return {
    req: {
      headers: opts.xf ? { "x-forwarded-for": opts.xf } : {},
      socket: opts.socketIp ? { remoteAddress: opts.socketIp } : {},
      ip: opts.ip,
    },
    res: {},
    user: null,
    requestId: "test-req-id",
  } as unknown as TrpcContext;
}

async function expectTrpcCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    throw new Error(`expected TRPCError ${code}, but call succeeded`);
  } catch (err) {
    expect(
      (err as { code?: string }).code,
      `expected ${code}, got: ${(err as Error).message}`
    ).toBe(code);
  }
}

/** Mocks Redis pipeline to always allow the request (count=1).
 *  Returns 4-result tuples so dailyLlmCapCheck (4 ops) and
 *  slidingWindowCheck (2 ops) both see valid counts. */
function mockRedisAllowAll() {
  const redis = getRedisClient();
  return vi.spyOn(redis, "pipeline").mockImplementation(() => {
    return {
      incr: () => ({ pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1], [null, 1], [null, 1]]) }) }) as any,
      pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1], [null, 1], [null, 1]]) }) as any,
      exec: () => Promise.resolve([[null, 1], [null, 1], [null, 1], [null, 1]]),
    } as any;
  });
}

// ── PGlite harness (single instance for all DB tests) ───────────────────────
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
  const script = path.resolve(__dirname, "../../tests/integration/setup/pgliteServer.mjs");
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

async function seedTables() {
  const { getDb } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insurance_products (
      id serial PRIMARY KEY,
      "productCode" varchar(32) NOT NULL UNIQUE,
      name varchar(256) NOT NULL,
      description text,
      "coverageType" varchar(32) NOT NULL,
      "minPremium" numeric(18,2),
      "maxCoverageAmount" numeric(18,2),
      "minAge" integer,
      "maxAge" integer,
      "waitingPeriodDays" integer DEFAULT 0,
      "policyTermMonths" integer DEFAULT 12,
      "isActive" boolean NOT NULL DEFAULT true,
      "regulatoryApprovalRef" varchar(128),
      "naicomProductCode" varchar(64),
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rating_tables (
      id serial PRIMARY KEY,
      "productCode" text,
      "coverageClass" text,
      "effectiveFrom" timestamp NOT NULL,
      "effectiveTo" timestamp,
      status varchar(16) NOT NULL DEFAULT 'draft',
      version integer NOT NULL,
      "filedBy" integer,
      "approvedBy" integer,
      "naicomFilingRef" text,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rating_factors (
      id serial PRIMARY KEY,
      "tableId" integer NOT NULL,
      "factorType" varchar(32) NOT NULL,
      "factorKey" text NOT NULL,
      value numeric(18,6) NOT NULL,
      "minClamp" numeric(18,6),
      "maxClamp" numeric(18,6),
      "sortOrder" integer NOT NULL,
      "tenantId" integer,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);

  await db.execute(sql`
    DO $$ BEGIN
      CREATE TYPE "lead_source" AS ENUM ('advisor', 'estimate', 'landing');
    EXCEPTION WHEN duplicate_object THEN null;
    END $$`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS leads (
      id serial PRIMARY KEY,
      name varchar(128) NOT NULL,
      phone varchar(20) NOT NULL,
      product_interest varchar(64) NOT NULL,
      source "lead_source" NOT NULL,
      locale varchar(8) NOT NULL DEFAULT 'en',
      created_at timestamp NOT NULL DEFAULT now(),
      consent boolean NOT NULL
    )`);

  await db.execute(sql`
    INSERT INTO insurance_products ("productCode", name, "coverageType", "isActive")
    VALUES ('MOTOR-BASIC', 'Motor Basic Cover', 'motor', true)
    ON CONFLICT ("productCode") DO NOTHING`);

  const now = new Date();
  const rtResult = await db.execute(sql`
    INSERT INTO rating_tables ("productCode", "coverageClass", "effectiveFrom", "effectiveTo", status, version)
    VALUES ('MOTOR-BASIC', 'motor', ${new Date(now.getTime() - 86400000).toISOString()}, NULL, 'active', 1)
    RETURNING id`);

  const tableId = Number(
    (rtResult as unknown as { rows: { id: number }[] }).rows?.[0]?.id ??
    (rtResult as unknown as { id: number }[])[0]?.id
  );

  await db.execute(sql`
    INSERT INTO rating_factors ("tableId", "factorType", "factorKey", value, "sortOrder")
    VALUES (${tableId}, 'base', 'rate', 0.02, 1)`);
}

// ── Fake LLM server ─────────────────────────────────────────────────────────
let fakeLlmServer: http.Server | null = null;

async function startFakeLlmServer(statusCode: number) {
  const server = http.createServer((req, res) => {
    res.writeHead(statusCode, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "simulated LLM failure" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  fakeLlmServer = server;
  process.env.BUILT_IN_FORGE_API_URL = `http://127.0.0.1:${addr.port}`;
  process.env.BUILT_IN_FORGE_API_KEY = "test-key-w16";
}

function stopFakeLlmServer() {
  fakeLlmServer?.close();
  fakeLlmServer = null;
}

// ── Test suite ──────────────────────────────────────────────────────────────
describe("publicAdvisorRouter", () => {
  beforeAll(async () => {
    await startPglite();
    await seedTables();
  }, 60_000);

  afterAll(() => {
    pgliteChild?.kill();
    pgliteChild = null;
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. ESTIMATE
  // ═══════════════════════════════════════════════════════════════════════════
  describe("estimate", () => {
    it("returns exact-kobo premium matching the seeded base rate", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "127.0.0.1" }));
      const res = await caller.estimate({
        productCode: "MOTOR-BASIC",
        riskInputs: { sumInsured: 1_000_000, age: 35 },
      });

      expect(res.productCode).toBe("MOTOR-BASIC");
      expect(res.premiumKobo).toBe(2_010_000);
      expect(res.totalPayableNGN).toBeCloseTo(20_100, 2);
      expect(res.baseRate).toBe(0.02);
      expect(res.disclaimer).toContain("Estimate only");
      spy.mockRestore();
    });

    it("throws PRECONDITION_FAILED when no active rating table exists", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "127.0.0.1" }));
      await expectTrpcCode(
        caller.estimate({
          productCode: "NONEXISTENT-PRODUCT",
          riskInputs: { sumInsured: 500_000 },
        }),
        "PRECONDITION_FAILED"
      );
      spy.mockRestore();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. RATE LIMITING
  // ═══════════════════════════════════════════════════════════════════════════
  describe("advise rate limiting", () => {
    it("blocks the 11th advise request in the same hour", async () => {
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.50" }));
      const redis = getRedisClient();
      let slidingWindowCount = 0;

      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        return {
          incr: (key: string) => {
            if (key.includes(":advise:") && !key.includes("llm_daily")) slidingWindowCount++;
            return { pexpire: () => ({ exec: () => Promise.resolve([
              [null, slidingWindowCount], [null, 1],
              [null, slidingWindowCount], [null, 1],
            ]) }) } as any;
          },
          pexpire: () => ({ exec: () => Promise.resolve([
            [null, 1], [null, 1], [null, 1], [null, 1],
          ]) }) as any,
          exec: () => Promise.resolve([
            [null, slidingWindowCount], [null, 1],
            [null, slidingWindowCount], [null, 1],
          ]),
        } as any;
      });

      for (let i = 0; i < 10; i++) {
        try {
          await caller.advise({
            message: "What is motor insurance?",
            sessionId: `550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, "0")}`,
            locale: "en",
          });
        } catch (err) {
          const code = (err as { code?: string }).code;
          expect(code).not.toBe("TOO_MANY_REQUESTS");
        }
      }

      await expectTrpcCode(
        caller.advise({
          message: "Tell me more",
          sessionId: "550e8400-e29b-41d4-a716-446655440010",
          locale: "en",
        }),
        "TOO_MANY_REQUESTS"
      );

      spy.mockRestore();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. REDIS DOWN / PARTIAL RESULT
  // ═══════════════════════════════════════════════════════════════════════════
  describe("Redis resilience", () => {
    it("advise returns TOO_MANY_REQUESTS when Redis is unreachable", async () => {
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.51" }));
      const redis = getRedisClient();
      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        throw new Error("ECONNREFUSED");
      });

      await expectTrpcCode(
        caller.advise({
          message: "What products do you offer?",
          sessionId: "550e8400-e29b-41d4-a716-446655440002",
          locale: "en",
        }),
        "TOO_MANY_REQUESTS"
      );

      spy.mockRestore();
    });

    it("advise returns TOO_MANY_REQUESTS when Redis pipeline returns indeterminate count", async () => {
      // R3: partial/malformed Redis result → fail-closed
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.51" }));
      const redis = getRedisClient();
      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        return {
          incr: () => ({ pexpire: () => ({ exec: () => Promise.resolve([[null, null], [null, 1]]) }) }) as any,
          pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1]]) }) as any,
          exec: () => Promise.resolve([[null, null], [null, 1]]),
        } as any;
      });

      await expectTrpcCode(
        caller.advise({
          message: "What products do you offer?",
          sessionId: "550e8400-e29b-41d4-a716-446655440005",
          locale: "en",
        }),
        "TOO_MANY_REQUESTS"
      );

      spy.mockRestore();
    });

    it("estimate still works when Redis is down", async () => {
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.52" }));
      const redis = getRedisClient();
      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        throw new Error("ECONNREFUSED");
      });

      const res = await caller.estimate({
        productCode: "MOTOR-BASIC",
        riskInputs: { sumInsured: 2_000_000 },
      });

      expect(res.premiumKobo).toBe(4_020_000);

      spy.mockRestore();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. CAPTURE LEAD
  // ═══════════════════════════════════════════════════════════════════════════
  describe("captureLead", () => {
    it("rejects bad Nigerian phone number", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.60" }));
      await expectTrpcCode(
        caller.captureLead({
          name: "John Doe",
          phone: "12345",
          productInterest: "motor",
          source: "advisor",
          locale: "en",
          consent: true,
        }),
        "BAD_REQUEST"
      );
      spy.mockRestore();
    });

    it("rejects consent=false", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.61" }));
      await expectTrpcCode(
        caller.captureLead({
          name: "John Doe",
          phone: "+2348012345678",
          productInterest: "motor",
          source: "advisor",
          locale: "en",
          consent: false as unknown as true,
        }),
        "BAD_REQUEST"
      );
      spy.mockRestore();
    });

    it("honeypot triggered returns bot-filtered without persisting", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.62" }));
      const res = await caller.captureLead({
        name: "Bot",
        phone: "+2348012345678",
        productInterest: "motor",
        source: "landing",
        locale: "en",
        consent: true,
        website: "spam-site.com",
      });
      expect(res.leadId).toBe("bot-filtered");
      expect(res.status).toBe("accepted");
      spy.mockRestore();
    });

    it("captures a valid lead with +234 phone", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.63" }));
      const res = await caller.captureLead({
        name: "Amina Bello",
        phone: "+2348012345678",
        productInterest: "motor",
        source: "estimate",
        locale: "en",
        consent: true,
      });
      expect(typeof res.leadId).toBe("number");
      expect(res.status).toBe("captured");
      spy.mockRestore();
    });

    it("captures a valid lead with 0-prefixed phone", async () => {
      const spy = mockRedisAllowAll();
      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.64" }));
      const res = await caller.captureLead({
        name: "Chukwu Emeka",
        phone: "08012345678",
        productInterest: "health",
        source: "advisor",
        locale: "en",
        consent: true,
      });
      expect(typeof res.leadId).toBe("number");
      expect(res.status).toBe("captured");
      spy.mockRestore();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. LLM DOWN
  // ═══════════════════════════════════════════════════════════════════════════
  describe("LLM down", () => {
    it("returns SERVICE_UNAVAILABLE when LLM endpoint is dead", async () => {
      await startFakeLlmServer(503);
      const spy = mockRedisAllowAll();

      const caller = publicAdvisorRouter.createCaller(ctxFor({ socketIp: "192.168.1.70" }));
      await expectTrpcCode(
        caller.advise({
          message: "What is the best health plan?",
          sessionId: "550e8400-e29b-41d4-a716-446655440003",
          locale: "en",
        }),
        "SERVICE_UNAVAILABLE"
      );

      spy.mockRestore();
      stopFakeLlmServer();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. X-FORWARDED-FOR SPOOFING (R2)
  // ═══════════════════════════════════════════════════════════════════════════
  describe("X-Forwarded-For spoofing resistance", () => {
    it("honors req.ip (platform-resolved) over socket.remoteAddress", async () => {
      const redis = getRedisClient();
      const observedKeys: string[] = [];

      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        return {
          incr: (key: string) => {
            observedKeys.push(key);
            return { pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1]]) }) } as any;
          },
          pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1]]) }) as any,
          exec: () => Promise.resolve([[null, 1], [null, 1]]),
        } as any;
      });

      // Platform (Express/Fastify trust proxy) resolves XFF to req.ip = 10.0.0.99
      // Socket remoteAddress is the proxy's internal IP (127.0.0.1).
      // extractIp must use req.ip (the platform-resolved value).
      const caller = publicAdvisorRouter.createCaller(
        ctxFor({ ip: "10.0.0.99", socketIp: "127.0.0.1" })
      );

      try {
        await caller.advise({
          message: "Hello",
          sessionId: "550e8400-e29b-41d4-a716-446655440010",
          locale: "en",
        });
      } catch {
        // ignore LLM unavailability; we only care about the keys
      }

      spy.mockRestore();

      const slidingWindowKey = observedKeys.find(k => k.includes(":advise:"));
      expect(slidingWindowKey).toBeDefined();
      expect(slidingWindowKey).toContain("10.0.0.99");
      expect(slidingWindowKey).not.toContain("127.0.0.1");
    });

    it("falls back to XFF rightmost entry when req.ip and socket are absent", async () => {
      const redis = getRedisClient();
      const observedKeys: string[] = [];

      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        return {
          incr: (key: string) => {
            observedKeys.push(key);
            return { pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1]]) }) } as any;
          },
          pexpire: () => ({ exec: () => Promise.resolve([[null, 1], [null, 1]]) }) as any,
          exec: () => Promise.resolve([[null, 1], [null, 1]]),
        } as any;
      });

      // No req.ip, no socket.remoteAddress — only XFF.
      // Attacker sends: X-Forwarded-For: 1.2.3.4, 5.6.7.8, 10.0.0.99
      // extractIp must use the RIGHTMOST entry (10.0.0.99), not the spoofed leftmost.
      const caller = publicAdvisorRouter.createCaller(
        ctxFor({ xf: "1.2.3.4, 5.6.7.8, 10.0.0.99" })
      );

      try {
        await caller.advise({
          message: "Hello",
          sessionId: "550e8400-e29b-41d4-a716-446655440011",
          locale: "en",
        });
      } catch {
        // ignore LLM unavailability
      }

      spy.mockRestore();

      const slidingWindowKey = observedKeys.find(k => k.includes(":advise:"));
      expect(slidingWindowKey).toBeDefined();
      expect(slidingWindowKey).toContain("10.0.0.99");
      expect(slidingWindowKey).not.toContain("1.2.3.4");
    });

    it("still rate-limits when attacker rotates the leftmost spoofed IP", async () => {
      const redis = getRedisClient();
      let slidingWindowCount = 0;

      const spy = vi.spyOn(redis, "pipeline").mockImplementation(() => {
        return {
          incr: (key: string) => {
            if (key.includes(":advise:") && !key.includes("llm_daily")) slidingWindowCount++;
            return { pexpire: () => ({ exec: () => Promise.resolve([
              [null, slidingWindowCount], [null, 1],
              [null, slidingWindowCount], [null, 1],
            ]) }) } as any;
          },
          pexpire: () => ({ exec: () => Promise.resolve([
            [null, 1], [null, 1], [null, 1], [null, 1],
          ]) }) as any,
          exec: () => Promise.resolve([
            [null, slidingWindowCount], [null, 1],
            [null, slidingWindowCount], [null, 1],
          ]),
        } as any;
      });

      // Attacker rotates leftmost IP but the proxy appends the SAME rightmost IP.
      // All requests should hit the same rate-limit bucket.
      const spoofedIps = ["1.2.3.4", "2.3.4.5", "3.4.5.6", "4.5.6.7"];
      for (let i = 0; i < 10; i++) {
        const xf = `${spoofedIps[i % spoofedIps.length]}, 10.0.0.99`;
        // Simulate platform resolving XFF to req.ip = 10.0.0.99
        const caller = publicAdvisorRouter.createCaller(ctxFor({ ip: "10.0.0.99", xf }));
        try {
          await caller.advise({
            message: `msg ${i}`,
            sessionId: `550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, "0")}`,
            locale: "en",
          });
        } catch (err) {
          const code = (err as { code?: string }).code;
          expect(code).not.toBe("TOO_MANY_REQUESTS");
        }
      }

      // 11th request with a fresh leftmost spoof but same rightmost proxy IP
      const caller11 = publicAdvisorRouter.createCaller(
        ctxFor({ ip: "10.0.0.99", xf: "9.9.9.9, 10.0.0.99" })
      );
      await expectTrpcCode(
        caller11.advise({
          message: "overflow",
          sessionId: "550e8400-e29b-41d4-a716-446655440020",
          locale: "en",
        }),
        "TOO_MANY_REQUESTS"
      );

      spy.mockRestore();
    });
  });
});
