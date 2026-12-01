/**
 * 2026-12-01 (W8-A item 3): payPremiumFlow (audit #3), policy lifecycle
 * (audit #7) and KYC capture (audit #11) — conversation-flow tests at the
 * engine boundary against a LIVE stubbed HTTP platform (same harness as
 * fabrication.test.ts: no mocked client objects). Proves the flows call the
 * REAL memberChannel endpoints with the REAL wire format and that every
 * backend failure fails closed (no invented amounts/links/statuses).
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { ConversationEngine } from "../engine/conversation";
import { InsuranceIntentClassifier } from "../engine/intent";
import { PlatformClient, loadPlatformConfig } from "../clients/platform";

const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
afterEach(() => errSpy.mockClear());

interface StubCall {
  procedure: string;
  body?: unknown;
}

/** Live local HTTP tRPC stub; handler shapes responses per procedure. */
async function withPlatform(
  handler: (proc: string, body: unknown) => unknown,
  run: (engine: ConversationEngine, calls: StubCall[]) => Promise<void>
) {
  const http = await import("node:http");
  const calls: StubCall[] = [];
  const server = http.createServer((req, res) => {
    const proc = decodeURIComponent(
      (req.url ?? "").replace(/^\/api\/trpc\//, "").split("?")[0]
    );
    let raw = "";
    req.on("data", c => (raw += c));
    req.on("end", () => {
      let body: unknown;
      try {
        const parsed = JSON.parse(raw || "{}");
        // channel-core posts { json: input } (superjson), GETs ?input={json:...}
        body = parsed?.json ?? parsed?.input?.json ?? parsed?.input ?? parsed;
      } catch {
        body = undefined;
      }
      calls.push({ procedure: proc, body });
      const out = handler(proc, body);
      res.setHeader("content-type", "application/json");
      if (out === null) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "stub outage" }));
      } else {
        res.end(JSON.stringify({ result: { data: { json: out } } }));
      }
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const engine = new ConversationEngine(
      new InsuranceIntentClassifier(),
      new PlatformClient(
        loadPlatformConfig({
          PLATFORM_API_URL: `http://127.0.0.1:${port}`,
          PLATFORM_SERVICE_TOKEN: "test-token",
        } as NodeJS.ProcessEnv)
      )
    );
    await run(engine, calls);
  } finally {
    await new Promise(r => server.close(r));
  }
}

const PHONE = "2348012345678";

describe("payPremiumFlow (audit #3) — real memberChannel surface", () => {
  it("lists REAL due premiums, issues a REAL link, confirms with REAL verify", async () => {
    await withPlatform(
      (proc, body) => {
        if (proc === "memberChannel.channelPremiumDue") {
          return {
            found: true,
            due: [
              {
                premiumId: 42,
                policyNumber: "POL-REAL-1",
                amount: "18500.00",
                currency: "NGN",
                dueDate: "2026-12-20",
              },
            ],
          };
        }
        if (proc === "memberChannel.channelInitiatePremiumPayment") {
          // Assert the request carries the server-side identifiers only.
          expect(body).toMatchObject({ phone: PHONE, premiumId: 42 });
          expect(
            typeof (body as { idempotencyKey?: string }).idempotencyKey
          ).toBe("string");
          return {
            reference: "PP-POL-REAL-1-test",
            authorizationUrl: "https://pay.example/checkout/abc",
            amount: "18500.00",
            currency: "NGN",
            policyNumber: "POL-REAL-1",
          };
        }
        if (proc === "memberChannel.channelVerifyPremiumPayment") {
          return {
            reference: "PP-POL-REAL-1-test",
            status: "success",
            amount: "18500.00",
            currency: "NGN",
            idempotent: false,
          };
        }
        return null;
      },
      async (engine, calls) => {
        const r1 = await engine.processMessage(PHONE, "pay premium");
        expect(r1.text).toContain("due premiums");
        expect(r1.list?.sections[0].rows[0].id).toBe("payprem_42");
        expect(r1.list?.sections[0].rows[0].title).toContain("18,500");

        const r2 = await engine.processMessage(PHONE, "payprem_42");
        expect(r2.text).toContain("https://pay.example/checkout/abc");
        expect(r2.text).toContain("POL-REAL-1");

        const r3 = await engine.processMessage(PHONE, "paid");
        expect(r3.text).toContain("Payment confirmed");
        expect(r3.text).toContain("PP-POL-REAL-1-test");

        // The engine really called all three endpoints in order.
        expect(calls.map(c => c.procedure)).toEqual([
          "memberChannel.channelPremiumDue",
          "memberChannel.channelInitiatePremiumPayment",
          "memberChannel.channelVerifyPremiumPayment",
        ]);
      }
    );
  });

  it("fails closed when the platform is unreachable — no invented data", async () => {
    await withPlatform(
      () => null, // every call 500s
      async engine => {
        const res = await engine.processMessage(PHONE, "pay premium");
        expect(res.text).toContain("couldn't verify");
        expect(res.text).not.toMatch(/₦\d/);
        expect(res.text).not.toContain("http");
      }
    );
  });

  it("honest empty state when nothing is due", async () => {
    await withPlatform(
      () => ({ found: true, due: [] }),
      async engine => {
        const res = await engine.processMessage(PHONE, "pay premium");
        expect(res.text).toContain("no premiums due");
      }
    );
  });

  it("unpaid gateway status is reported honestly (no fake receipt)", async () => {
    await withPlatform(
      proc => {
        if (proc === "memberChannel.channelPremiumDue") {
          return {
            found: true,
            due: [
              {
                premiumId: 7,
                policyNumber: "POL-X",
                amount: "1000.00",
                currency: "NGN",
                dueDate: null,
              },
            ],
          };
        }
        if (proc === "memberChannel.channelInitiatePremiumPayment") {
          return {
            reference: "PP-POL-X-1",
            authorizationUrl: "https://pay.example/x",
            amount: "1000.00",
            currency: "NGN",
            policyNumber: "POL-X",
          };
        }
        if (proc === "memberChannel.channelVerifyPremiumPayment") {
          return {
            reference: "PP-POL-X-1",
            status: "pending",
            amount: "1000.00",
            currency: "NGN",
            idempotent: false,
          };
        }
        return null;
      },
      async engine => {
        await engine.processMessage(PHONE, "pay premium");
        await engine.processMessage(PHONE, "payprem_7");
        const res = await engine.processMessage(PHONE, "paid");
        expect(res.text).toContain("hasn't confirmed");
        expect(res.text).not.toContain("Payment confirmed");
      }
    );
  });
});

describe("policy lifecycle (audit #7)", () => {
  it("renewal intent shows REAL policies with renewal dates", async () => {
    await withPlatform(
      proc => {
        if (proc === "memberChannel.channelPolicyLifecycle") {
          return {
            found: true,
            policies: [
              {
                id: 1,
                policyNumber: "POL-LIFE-1",
                status: "active",
                annualPremium: "25000",
                renewalDate: "2027-01-15",
                endDate: "2027-01-15",
              },
            ],
          };
        }
        return null;
      },
      async engine => {
        const res = await engine.processMessage(PHONE, "renew my policy");
        expect(res.text).toContain("POL-LIFE-1");
        expect(res.text).toContain("25,000");
        expect(res.text).toContain("renewal");
      }
    );
  });

  it("endorsement intent shows REAL policies + honest app handoff", async () => {
    await withPlatform(
      proc => {
        if (proc === "memberChannel.channelPolicyLifecycle") {
          return {
            found: true,
            policies: [
              {
                id: 2,
                policyNumber: "POL-END-1",
                status: "bound",
                annualPremium: null,
                renewalDate: null,
                endDate: null,
              },
            ],
          };
        }
        return null;
      },
      async engine => {
        const res = await engine.processMessage(PHONE, "endorsement");
        expect(res.text).toContain("POL-END-1");
        expect(res.text).toContain("InsurePortal app");
        // Never pretends a change was recorded.
        expect(res.text).not.toMatch(/changed|updated successfully/i);
      }
    );
  });
});

describe("KYC on WhatsApp (audit #11)", () => {
  it("document capture lands in the SAME pipeline (pending) — never a local pass", async () => {
    await withPlatform(
      (proc, body) => {
        if (proc === "memberChannel.channelSubmitKycDocument") {
          expect(body).toMatchObject({
            phone: PHONE,
            idDocType: "nin",
            idDocUrl: "https://media.example/doc123",
          });
          return {
            sessionId: 99,
            status: "pending",
            message: "queued",
          };
        }
        return null;
      },
      async engine => {
        const r1 = await engine.processMessage(PHONE, "verify my identity");
        expect(r1.text).toContain("Which document");

        const r2 = await engine.processMessage(PHONE, "nin");
        expect(r2.text).toContain("photo");

        // Photo arrives as media (webhook forwards image link).
        const r3 = await engine.processMessage(PHONE, "", {
          url: "https://media.example/doc123",
          kind: "image",
        });
        expect(r3.text).toContain("same verification pipeline");
        expect(r3.text).toContain("session 99");
        // Never a channel-local verification claim.
        expect(r3.text).not.toMatch(/you('re| are) (now )?verified/i);
      }
    );
  });

  it("fails closed when the KYC surface is unreachable", async () => {
    await withPlatform(
      () => null,
      async engine => {
        await engine.processMessage(PHONE, "kyc");
        await engine.processMessage(PHONE, "nin");
        const res = await engine.processMessage(PHONE, "", {
          url: "https://media.example/x",
          kind: "image",
        });
        expect(res.text).toContain("couldn't verify");
      }
    );
  });
});
