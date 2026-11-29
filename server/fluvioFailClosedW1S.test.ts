/**
 * fluvioFailClosedW1S.test.ts — 2026-11-29 (W1-S)
 *
 * Pins the fail-closed fluvio publish contract (audit 4.5/10 — every event
 * was silently dropped at the old warn-and-drop at server/fluvio.ts:126-131;
 * patch base from W1-I, hardened per lead decision):
 *
 *   (i)   connection failure → THROWS FluvioPublishError on a compliance
 *         topic (fraud.alert / aml.* / naicom.*); on a non-compliance topic
 *         it resolves with a loud structured error (never silent).
 *   (ii)  200 {"status":"buffered"} is treated as FAILURE — the teeth
 *         against the stub fluvio-producer sidecar (T-W1-2): only an
 *         explicit delivered acknowledgement counts as success.
 *   (iii) 200 {"status":"delivered"} → success (no throw, no error log).
 *   (iv)  FLUVIO_FAIL_CLOSED=all forces throws on non-compliance topics too.
 *   (v)   FLUVIO_FAIL_CLOSED=none restores legacy warn-only (TESTS ONLY).
 *   (vi)  every non-delivered publish increments
 *         pos_fluvio_publish_failures_total (pageable degradation signal).
 *
 * No mocks on the production path: the "sidecar" is a REAL local HTTP server
 * whose behavior is flipped between requests via `serverMode` (buffered /
 * delivered / http500 / tcp-reset). FLUVIO_HTTP_URL / FLUVIO_FAIL_CLOSED are
 * module-level consts, so the module is re-imported per scenario with
 * vi.resetModules().
 */
import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let sidecar: Server | null = null;
let sidecarPort = 0;
type Mode = "buffered" | "delivered" | "http500" | "reset";
let serverMode: Mode = "delivered";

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

beforeAll(async () => {
  sidecarPort = await probeFreePort();
  sidecar = createServer((req, res) => {
    if (serverMode === "reset") {
      req.socket.destroy();
      return;
    }
    if (serverMode === "http500") {
      res.statusCode = 500;
      res.end("boom");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: serverMode })); // "buffered" | "delivered"
  });
  await new Promise<void>(resolve => sidecar!.listen(sidecarPort, "127.0.0.1", resolve));
  process.env.FLUVIO_HTTP_URL = `http://127.0.0.1:${sidecarPort}`;
});

afterAll(async () => {
  await new Promise(resolve => sidecar?.close(resolve));
});

async function freshFluvio(failClosed?: string) {
  vi.resetModules();
  if (failClosed === undefined) delete process.env.FLUVIO_FAIL_CLOSED;
  else process.env.FLUVIO_FAIL_CLOSED = failClosed;
  process.env.FLUVIO_HTTP_URL = `http://127.0.0.1:${sidecarPort}`;
  return import("./fluvio");
}

/** fluvio + the SAME logger module instance it imports (one registry). */
async function freshFluvioAndLogger(failClosed?: string) {
  vi.resetModules();
  if (failClosed === undefined) delete process.env.FLUVIO_FAIL_CLOSED;
  else process.env.FLUVIO_FAIL_CLOSED = failClosed;
  process.env.FLUVIO_HTTP_URL = `http://127.0.0.1:${sidecarPort}`;
  const logger = (await import("./_core/logger")).default;
  const fluvio = await import("./fluvio");
  return { logger, ...fluvio };
}

describe("fluvio fail-closed publish contract (2026-11-29, W1-S)", () => {
  it("(i) connection failure → THROWS FluvioPublishError on a compliance topic", async () => {
    serverMode = "reset"; // genuine TCP failure
    const { publishToFluvio, FluvioPublishError } = await freshFluvio();
    await expect(
      publishToFluvio("fraud.alert", { alertId: 1 })
    ).rejects.toBeInstanceOf(FluvioPublishError);
    await expect(
      publishToFluvio("fraud.alert", { alertId: 1 })
    ).rejects.toMatchObject({ topic: "fraud.alert", name: "FluvioPublishError" });
  });

  it("(i) connection failure → resolves with a LOUD error on a non-compliance topic (never silent)", async () => {
    serverMode = "reset";
    const { logger, publishToFluvio } = await freshFluvioAndLogger();
    const errSpy = vi.spyOn(logger, "error");
    await expect(
      publishToFluvio("journey.event", { journeyId: "j1", step: "s", status: "ok" })
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalled();
    expect(JSON.stringify(errSpy.mock.calls)).toContain("journey.event");
    errSpy.mockRestore();
  });

  it("(ii) 200 {'status':'buffered'} (stub sidecar) is FAILURE → throws on compliance topic", async () => {
    serverMode = "buffered";
    const { publishToFluvio, FluvioPublishError } = await freshFluvio();
    await expect(
      publishToFluvio("aml.screening.results", { filingId: 7 })
    ).rejects.toBeInstanceOf(FluvioPublishError);
    await expect(
      publishToFluvio("aml.screening.results", { filingId: 7 })
    ).rejects.toThrow(/NOT delivered/);
  });

  it("(ii) 200 {'status':'buffered'} on non-compliance topic → loud error, no throw", async () => {
    serverMode = "buffered";
    const { logger, publishToFluvio } = await freshFluvioAndLogger();
    const errSpy = vi.spyOn(logger, "error");
    await expect(
      publishToFluvio("journey.event", { journeyId: "j2", step: "s", status: "ok" })
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("(iii) 200 {'status':'delivered'} → success (no throw, no error log)", async () => {
    serverMode = "delivered";
    const { logger, publishToFluvio } = await freshFluvioAndLogger();
    const errSpy = vi.spyOn(logger, "error");
    await expect(
      publishToFluvio("fraud.alert", { alertId: 3 })
    ).resolves.toBeUndefined();
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("(iv) FLUVIO_FAIL_CLOSED=all forces a throw on non-compliance topics too", async () => {
    serverMode = "buffered";
    const { publishToFluvio, FluvioPublishError } = await freshFluvio("all");
    await expect(
      publishToFluvio("journey.event", { journeyId: "j3", step: "s", status: "ok" })
    ).rejects.toBeInstanceOf(FluvioPublishError);
  });

  it("(v) FLUVIO_FAIL_CLOSED=none restores legacy warn-only even on compliance topics (TESTS ONLY)", async () => {
    serverMode = "reset";
    const { publishToFluvio } = await freshFluvio("none");
    await expect(
      publishToFluvio("fraud.alert", { alertId: 9 })
    ).resolves.toBeUndefined();
  });

  it("(vi) non-delivered publishes increment pos_fluvio_publish_failures_total", async () => {
    serverMode = "buffered";
    const { publishToFluvio } = await freshFluvio();
    const { registry } = await import("./metrics");
    await expect(
      publishToFluvio("fraud.alert", { alertId: 11 })
    ).rejects.toBeInstanceOf(Error);
    await publishToFluvio("journey.event", { journeyId: "j4", step: "s", status: "ok" });
    const text = await registry.metrics();
    expect(text).toContain('pos_fluvio_publish_failures_total{topic="fraud.alert",outcome="thrown"}');
    expect(text).toContain('pos_fluvio_publish_failures_total{topic="journey.event",outcome="logged"}');
  });

  it("HTTP 500 on a compliance topic → throws", async () => {
    serverMode = "http500";
    const { publishToFluvio, FluvioPublishError } = await freshFluvio();
    await expect(
      publishToFluvio("naicom.report.generated", { reportId: 5 })
    ).rejects.toBeInstanceOf(FluvioPublishError);
  });
});
