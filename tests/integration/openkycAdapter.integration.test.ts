/**
 * W7-C item 1 — OpenKYC document-verification adapter, wire-boundary tests.
 *
 * The ONLY double is the OpenKYC (FaceOnLive IDKit) HTTP boundary itself,
 * implemented here as a real local HTTP server speaking the project's actual
 * gradio-style protocol (verified against
 * FaceOnLive/ID-Verification-OpenKYC idkit_cloud_function/
 * functions/src/services/verification.service.js):
 *   POST /gradio_api/call/{endpoint} {data:[...]} → {event_id}
 *   GET  /gradio_api/call/{endpoint}/{event_id}   → SSE, result on
 *                                                   `event: complete` frame
 * Env is read lazily by the adapter (config() per call), so each test sets
 * OPENKYC_URL / OPENKYC_API_KEY explicitly. No production-path mocks.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  FACE_MATCH_THRESHOLD,
  OpenKycDocumentVerificationProvider,
  getDocumentVerificationProvider,
  isOpenKycConfigured,
} from "../../server/lib/openkycClient";

// ── Wire server ──────────────────────────────────────────────────────────────

type WireHandler = (
  body: unknown,
  path: string
) => { status: number; json?: unknown; sse?: string };

let wireHandler: WireHandler = () => ({ status: 500, json: { error: "unset" } });
let wire: http.Server;
let wirePort = 0;
let lastAuthHeader: string | undefined;
const callsSeen: string[] = [];

function sseComplete(data: unknown): string {
  return `event: complete\ndata: ${JSON.stringify([{ data }])}\n\n`;
}

beforeAll(async () => {
  wire = http.createServer((req, res) => {
    lastAuthHeader = req.headers.authorization;
    callsSeen.push(`${req.method} ${req.url}`);
    let raw = "";
    req.on("data", c => (raw += c));
    req.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      const out = wireHandler(body, req.url ?? "");
      if (out.sse !== undefined) {
        res.writeHead(out.status, { "Content-Type": "text/event-stream" });
        res.end(out.sse);
      } else {
        res.writeHead(out.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out.json ?? {}));
      }
    });
  });
  await new Promise<void>(r => wire.listen(0, "127.0.0.1", r));
  wirePort = (wire.address() as AddressInfo).port;
});

afterAll(() => wire?.close());

function useWire() {
  process.env.OPENKYC_URL = `http://127.0.0.1:${wirePort}`;
  process.env.OPENKYC_API_KEY = "w7c-test-openkyc-token";
}

function clearEnv() {
  delete process.env.OPENKYC_URL;
  delete process.env.OPENKYC_API_KEY;
}

const FRONT = "ZnJvbnQtaW1hZ2U="; // "front-image"
const BACK = "YmFjay1pbWFnZQ==";
const SELFIE = "c2VsZmll";

const RECOGNITION_RESULT = {
  documentName: "Nigeria - National ID Card",
  ocr: {
    fullName: "Adaeze Test Person",
    documentNumber: "12345678901",
    dateOfBirth: "1990-01-01",
    expiryDate: "2034-12-31",
  },
  image: { portrait: "cG9ydHJhaXQ=" },
};

// Real protocol: start endpoint returns {event_id}; result endpoint streams SSE.
function recognitionWire(result: unknown): WireHandler {
  return (body, path) => {
    // Exact-match the START endpoints (a GET result URL also starts with
    // "/gradio_api/call/id_recognition" — prefix matching would misroute).
    if (
      path === "/gradio_api/call/id_recognition_base64" ||
      path === "/gradio_api/call/id_recognition_oneside_base64"
    ) {
      return { status: 200, json: { event_id: "evt-rec-1" } };
    }
    if (path.includes("/evt-rec-1")) {
      return { status: 200, sse: sseComplete(result) };
    }
    return { status: 404, json: { error: "unknown path" } };
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("openkyc adapter — configuration discipline (fail-closed)", () => {
  it("unconfigured provider → PRECONDITION_FAILED, no fabricated default", async () => {
    clearEnv();
    expect(isOpenKycConfigured()).toBe(false);
    expect(() => getDocumentVerificationProvider()).toThrowError(
      /not configured/i
    );
    await expect(
      new OpenKycDocumentVerificationProvider().verifyDocument({
        frontImageBase64: FRONT,
      })
    ).rejects.toThrowError(/not configured/i);
  });

  it("configured provider → isOpenKycConfigured true, selection explicit", () => {
    useWire();
    expect(isOpenKycConfigured()).toBe(true);
    const p = getDocumentVerificationProvider();
    expect(p.name).toBe("openkyc");
  });
});

describe("openkyc adapter — real gradio protocol round-trip", () => {
  it("one-sided recognition: id_recognition_oneside_base64 → verified with OCR fields", async () => {
    useWire();
    callsSeen.length = 0;
    wireHandler = recognitionWire(RECOGNITION_RESULT);
    const res = await new OpenKycDocumentVerificationProvider().verifyDocument({
      frontImageBase64: FRONT,
    });
    expect(res.verified).toBe(true);
    expect(res.documentName).toBe("Nigeria - National ID Card");
    expect(res.fullName).toBe("Adaeze Test Person");
    expect(res.documentNumber).toBe("12345678901");
    expect(res.dateOfBirth).toBe("1990-01-01");
    expect(res.expiryDate).toBe("2034-12-31");
    // Protocol fidelity: start + SSE await on the one-sided endpoints,
    // Bearer auth on every call.
    expect(callsSeen).toContain(
      "POST /gradio_api/call/id_recognition_oneside_base64"
    );
    expect(
      callsSeen.some(c =>
        c.startsWith(
          "GET /gradio_api/call/id_recognition_oneside_base64/evt-rec-1"
        )
      )
    ).toBe(true);
    expect(lastAuthHeader).toBe("Bearer w7c-test-openkyc-token");
  });

  it("two-sided recognition: id_recognition_base64 start + id_recognition result", async () => {
    useWire();
    callsSeen.length = 0;
    wireHandler = recognitionWire(RECOGNITION_RESULT);
    const res = await new OpenKycDocumentVerificationProvider().verifyDocument({
      frontImageBase64: FRONT,
      backImageBase64: BACK,
    });
    expect(res.verified).toBe(true);
    expect(callsSeen).toContain("POST /gradio_api/call/id_recognition_base64");
    expect(
      callsSeen.some(c =>
        c.startsWith("GET /gradio_api/call/id_recognition/evt-rec-1")
      )
    ).toBe(true);
  });

  it("selfie supplied + portrait present → compare_face_base64 similarity gates verification", async () => {
    useWire();
    wireHandler = (body, path) => {
      if (path === "/gradio_api/call/id_recognition_oneside_base64") {
        return { status: 200, json: { event_id: "evt-rec-2" } };
      }
      if (path.includes("/evt-rec-2")) {
        return { status: 200, sse: sseComplete(RECOGNITION_RESULT) };
      }
      if (path === "/gradio_api/call/compare_face_base64") {
        return { status: 200, json: { event_id: "evt-cmp-1" } };
      }
      if (path.includes("/evt-cmp-1")) {
        return {
          status: 200,
          sse: sseComplete({ result: "same person", similarity: 0.91 }),
        };
      }
      return { status: 404, json: {} };
    };
    const res = await new OpenKycDocumentVerificationProvider().verifyDocument({
      frontImageBase64: FRONT,
      selfieBase64: SELFIE,
    });
    expect(res.verified).toBe(true);
    expect(res.faceMatchScore).toBe(0.91);
  });

  it("face similarity below threshold → NOT verified (adjudication policy)", async () => {
    useWire();
    wireHandler = (body, path) => {
      if (path === "/gradio_api/call/id_recognition_oneside_base64") {
        return { status: 200, json: { event_id: "evt-rec-3" } };
      }
      if (path.includes("/evt-rec-3")) {
        return { status: 200, sse: sseComplete(RECOGNITION_RESULT) };
      }
      if (path === "/gradio_api/call/compare_face_base64") {
        return { status: 200, json: { event_id: "evt-cmp-2" } };
      }
      if (path.includes("/evt-cmp-2")) {
        return {
          status: 200,
          sse: sseComplete({
            result: "different person",
            similarity: FACE_MATCH_THRESHOLD - 0.2,
          }),
        };
      }
      return { status: 404, json: {} };
    };
    const res = await new OpenKycDocumentVerificationProvider().verifyDocument({
      frontImageBase64: FRONT,
      selfieBase64: SELFIE,
    });
    expect(res.verified).toBe(false);
    expect(res.reason).toMatch(/below threshold/i);
  });

  it("selfie supplied but document has no portrait → NOT verified (cannot compare)", async () => {
    useWire();
    wireHandler = recognitionWire({
      documentName: "Nigeria - Driver License",
      ocr: { fullName: "No Portrait Person" },
      image: {},
    });
    const res = await new OpenKycDocumentVerificationProvider().verifyDocument({
      frontImageBase64: FRONT,
      selfieBase64: SELFIE,
    });
    expect(res.verified).toBe(false);
    expect(res.reason).toMatch(/no portrait/i);
  });

  it("empty recognition result → NOT verified (but no error)", async () => {
    useWire();
    wireHandler = recognitionWire({});
    const res = await new OpenKycDocumentVerificationProvider().verifyDocument({
      frontImageBase64: FRONT,
    });
    expect(res.verified).toBe(false);
    expect(res.reason).toMatch(/not recognized/i);
  });
});

describe("openkyc adapter — failure paths are honest (never verified)", () => {
  it("provider HTTP 500 → SERVICE_UNAVAILABLE", async () => {
    useWire();
    wireHandler = () => ({ status: 500, json: { error: "boom" } });
    await expect(
      new OpenKycDocumentVerificationProvider().verifyDocument({
        frontImageBase64: FRONT,
      })
    ).rejects.toThrowError(/HTTP 500/i);
  });

  it("start response without event_id → SERVICE_UNAVAILABLE", async () => {
    useWire();
    wireHandler = () => ({ status: 200, json: { not_an_event: true } });
    await expect(
      new OpenKycDocumentVerificationProvider().verifyDocument({
        frontImageBase64: FRONT,
      })
    ).rejects.toThrowError(/no event_id/i);
  });

  it("stream ends without a complete event → SERVICE_UNAVAILABLE", async () => {
    useWire();
    wireHandler = (body, path) => {
      if (path.startsWith("/gradio_api/call/id_recognition")) {
        return { status: 200, json: { event_id: "evt-x" } };
      }
      return { status: 200, sse: "event: error\ndata: null\n\n" };
    };
    await expect(
      new OpenKycDocumentVerificationProvider().verifyDocument({
        frontImageBase64: FRONT,
      })
    ).rejects.toThrowError(/without a complete event/i);
  });

  it("transport failure (nothing listening) → SERVICE_UNAVAILABLE", async () => {
    process.env.OPENKYC_URL = "http://127.0.0.1:1"; // closed port
    process.env.OPENKYC_API_KEY = "k";
    await expect(
      new OpenKycDocumentVerificationProvider().verifyDocument({
        frontImageBase64: FRONT,
      })
    ).rejects.toThrowError(/unreachable/i);
  });
});
