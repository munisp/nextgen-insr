/**
 * OpenKYC document-verification adapter (2026-12-01, W7-C item 1).
 *
 * RESEARCH BASIS — this adapter is written against the REAL OpenKYC
 * open-source project (FaceOnLive/ID-Verification-OpenKYC on GitHub), whose
 * server component (idkit_cloud_function/functions/src/services/
 * verification.service.js) documents the actual wire protocol. No endpoint
 * is invented; every call below exists verbatim in the project source:
 *
 *   POST {SERVER_URL}/gradio_api/call/id_recognition_base64
 *        {data: [frontB64, backB64]}            → {event_id}   (two-sided)
 *   POST {SERVER_URL}/gradio_api/call/id_recognition_oneside_base64
 *        {data: [frontB64]}                     → {event_id}   (one-sided)
 *   GET  {SERVER_URL}/gradio_api/call/{id_recognition|id_recognition_oneside_base64}/{event_id}
 *        Accept: text/event-stream              → SSE; the payload is the
 *        `data:` JSON array on the `event: complete` frame; the result
 *        object is parsed[0].data ({documentName, ocr:{...}, image:{portrait,...}})
 *   POST {SERVER_URL}/gradio_api/call/compare_face_base64
 *        {data: [face1B64, face2B64]}           → {event_id}; result stream
 *        yields {result, similarity} (parsed[0].data).
 *
 *   Auth: `Authorization: Bearer {ACCESS_TOKEN}` on every call
 *   (api.service.js: axios default headers).
 *
 * DOCUMENTED GAP (ticketed T-W7C-1): the project's OCR result field names
 * vary by document template and are not formally specified beyond
 * {documentName, ocr, image}. Name/number/DOB/expiry extraction below is
 * therefore defensive (multiple known key spellings) and the RAW result is
 * always returned for audit.
 *
 * DISCIPLINE (standing rules):
 *   - Unconfigured (OPENKYC_URL / OPENKYC_API_KEY unset) → PRECONDITION_FAILED.
 *     NO fabricated localhost default (W7-A kyb.ts pattern).
 *   - Transport/HTTP/stream failure → SERVICE_UNAVAILABLE. Malformed result
 *     → SERVICE_UNAVAILABLE. Nothing is ever "verified" on an error path.
 *   - Provider selection is EXPLICIT (getDocumentVerificationProvider below)
 *     — there is NO silent fallback between providers; the NIBSS path
 *     (verifyKycWithNibss) and this adapter are chosen by the caller, never
 *     cascaded.
 */

import { TRPCError } from "@trpc/server";

import { logger } from "../_core/logger";

// ─── Provider seam ───────────────────────────────────────────────────────────

export interface KycDocumentVerificationRequest {
  /** Front side of the ID document, base64-encoded (required). */
  frontImageBase64: string;
  /** Back side, base64 (optional — one-sided recognition when absent). */
  backImageBase64?: string;
  /**
   * Selfie for face-vs-document-portrait comparison (optional). When
   * supplied, verification ALSO requires the real OpenKYC
   * compare_face_base64 similarity to clear FACE_MATCH_THRESHOLD.
   */
  selfieBase64?: string;
}

export interface KycDocumentVerificationResult {
  verified: boolean;
  /** Provider-reported document template name (e.g. "Nigeria - ID Card"). */
  documentName: string | null;
  /** Defensively extracted OCR fields (see DOCUMENTED GAP note above). */
  fullName: string | null;
  documentNumber: string | null;
  dateOfBirth: string | null;
  expiryDate: string | null;
  /** compare_face similarity (0..1) when a selfie was supplied. */
  faceMatchScore: number | null;
  /** Failure detail when verified === false (never on error paths). */
  reason: string | null;
  /** The complete provider result, for audit. */
  raw: unknown;
}

export interface KycDocumentVerificationProvider {
  readonly name: string;
  verifyDocument(
    req: KycDocumentVerificationRequest
  ): Promise<KycDocumentVerificationResult>;
}

// ─── OpenKYC (FaceOnLive IDKit) implementation ──────────────────────────────

/**
 * Adapter-side face-match adjudication threshold (0..1 similarity). This is
 * OUR policy constant, clearly labelled — the provider returns a raw
 * similarity score; what counts as a match is an adjudication decision.
 */
export const FACE_MATCH_THRESHOLD = 0.6;

const REQUEST_TIMEOUT_MS = 30_000; // matches the project client's timeout

function config(): { url: string; apiKey: string } {
  return {
    url: (process.env.OPENKYC_URL ?? "").replace(/\/+$/, ""),
    apiKey: process.env.OPENKYC_API_KEY ?? "",
  };
}

function requireConfig(): { url: string; apiKey: string } {
  const { url, apiKey } = config();
  if (!url || !apiKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "OpenKYC provider is not configured (OPENKYC_URL / OPENKYC_API_KEY) — document verification via OpenKYC is unavailable (fail-closed)",
    });
  }
  return { url, apiKey };
}

async function openkycFetch(
  path: string,
  init: { method: "GET" | "POST"; body?: unknown; sse?: boolean }
): Promise<{ status: number; text: string }> {
  const { url, apiKey } = requireConfig();
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(init.body !== undefined
          ? { "Content-Type": "application/json" }
          : {}),
        ...(init.sse ? { Accept: "text/event-stream" } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn(`[OpenKYC] ${init.method} ${path} transport failure: ${String(err)}`);
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "OpenKYC provider unreachable — please retry",
    });
  }
  const text = await res.text().catch(() => "");
  return { status: res.status, text };
}

/** Start a gradio-style async call → event_id (real protocol step 1). */
async function startEvent(endpoint: string, data: string[]): Promise<string> {
  const res = await openkycFetch(`/gradio_api/call/${endpoint}`, {
    method: "POST",
    body: { data },
  });
  if (res.status !== 200) {
    logger.warn(`[OpenKYC] start ${endpoint} → HTTP ${res.status}`);
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `OpenKYC provider returned HTTP ${res.status}`,
    });
  }
  let eventId: unknown;
  try {
    eventId = (JSON.parse(res.text) as { event_id?: unknown }).event_id;
  } catch {
    eventId = undefined;
  }
  if (typeof eventId !== "string" || eventId.length === 0) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "OpenKYC provider returned no event_id (malformed response)",
    });
  }
  return eventId;
}

/**
 * Await the async result (real protocol step 2): GET the SSE stream and
 * take the `data:` JSON array of the `event: complete` frame; the result
 * payload is parsed[0].data (verified against verification.service.js).
 */
async function awaitEventData(
  endpoint: string,
  eventId: string
): Promise<Record<string, unknown>> {
  const res = await openkycFetch(
    `/gradio_api/call/${endpoint}/${encodeURIComponent(eventId)}`,
    { method: "GET", sse: true }
  );
  if (res.status !== 200) {
    logger.warn(`[OpenKYC] await ${endpoint}/${eventId} → HTTP ${res.status}`);
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `OpenKYC provider stream returned HTTP ${res.status}`,
    });
  }
  // Split into SSE frames (blank-line delimited), mirroring the project client.
  for (const frame of res.text.split(/\r?\n\r?\n/)) {
    if (!frame.startsWith("event: complete")) continue;
    const dataLine = frame
      .split(/\r?\n/)
      .find(l => l.startsWith("data: "));
    if (!dataLine) continue;
    try {
      const parsed = JSON.parse(dataLine.slice("data: ".length)) as Array<{
        data?: Record<string, unknown>;
      }>;
      if (parsed[0]?.data && typeof parsed[0].data === "object") {
        return parsed[0].data;
      }
    } catch {
      // fall through to the honest error below
    }
  }
  throw new TRPCError({
    code: "SERVICE_UNAVAILABLE",
    message:
      "OpenKYC stream ended without a complete event carrying result data",
  });
}

// Defensive OCR key extraction (DOCUMENTED GAP — see header).
function ocrString(
  ocr: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!ocr) return null;
  for (const k of keys) {
    const v = ocr[k];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return null;
}

export class OpenKycDocumentVerificationProvider
  implements KycDocumentVerificationProvider
{
  readonly name = "openkyc";

  async verifyDocument(
    req: KycDocumentVerificationRequest
  ): Promise<KycDocumentVerificationResult> {
    requireConfig(); // fail-closed before any network attempt

    // ── 1. Document recognition (real protocol: one-sided vs two-sided) ──
    const twoSided = Boolean(req.backImageBase64);
    const startEndpoint = twoSided
      ? "id_recognition_base64"
      : "id_recognition_oneside_base64";
    // The project client's result endpoint is "id_recognition" for the
    // two-sided call and "id_recognition_oneside_base64" for one-sided
    // (asymmetry verified in verification.service.js#getRecognitionResults).
    const resultEndpoint = twoSided
      ? "id_recognition"
      : "id_recognition_oneside_base64";
    const eventId = await startEvent(
      startEndpoint,
      twoSided
        ? [req.frontImageBase64, req.backImageBase64 as string]
        : [req.frontImageBase64]
    );
    const result = await awaitEventData(resultEndpoint, eventId);

    const ocr =
      result.ocr && typeof result.ocr === "object"
        ? (result.ocr as Record<string, unknown>)
        : null;
    const documentName =
      typeof result.documentName === "string" ? result.documentName : null;
    const image =
      result.image && typeof result.image === "object"
        ? (result.image as Record<string, unknown>)
        : null;
    const portrait =
      image && typeof image.portrait === "string" ? image.portrait : null;

    const recognized =
      result != null &&
      Object.keys(result).length > 0 &&
      (documentName != null || (ocr != null && Object.keys(ocr).length > 0));

    // ── 2. Optional selfie-vs-portrait comparison (real endpoint) ────────
    let faceMatchScore: number | null = null;
    let faceMatched: boolean | null = null;
    if (req.selfieBase64 && portrait) {
      const cmpEvent = await startEvent("compare_face_base64", [
        portrait,
        req.selfieBase64,
      ]);
      const cmp = await awaitEventData("compare_face_base64", cmpEvent);
      const similarity =
        typeof cmp.similarity === "number" ? cmp.similarity : null;
      faceMatchScore = similarity;
      faceMatched = similarity != null && similarity >= FACE_MATCH_THRESHOLD;
    } else if (req.selfieBase64 && !portrait) {
      // A selfie was supplied but the document carries no portrait — we
      // cannot perform the comparison the caller asked for: NOT verified.
      faceMatched = false;
    }

    const verified = recognized && faceMatched !== false;
    return {
      verified,
      documentName,
      fullName: ocrString(ocr, "fullName", "full_name", "name", "surnameAndGivenNames"),
      documentNumber: ocrString(ocr, "documentNumber", "document_number", "idNumber", "id_number", "number"),
      dateOfBirth: ocrString(ocr, "dateOfBirth", "date_of_birth", "dob", "birthDate"),
      expiryDate: ocrString(ocr, "expiryDate", "expiry_date", "dateOfExpiry", "expirationDate"),
      faceMatchScore,
      reason: verified
        ? null
        : !recognized
          ? "document not recognized (empty OCR result)"
          : faceMatched === false && faceMatchScore == null
            ? "selfie supplied but document has no portrait to compare against"
            : `face comparison similarity ${faceMatchScore} below threshold ${FACE_MATCH_THRESHOLD}`,
      raw: result,
    };
  }
}

// ─── Explicit provider selection (no silent fallback) ───────────────────────

/**
 * Returns the OpenKYC provider IFF it is configured; throws
 * PRECONDITION_FAILED otherwise. Callers choose providers explicitly —
 * there is no cascade into other providers here on purpose.
 */
export function getDocumentVerificationProvider(): KycDocumentVerificationProvider {
  requireConfig();
  return new OpenKycDocumentVerificationProvider();
}

/** Honest capability probe for health endpoints. */
export function isOpenKycConfigured(): boolean {
  const { url, apiKey } = config();
  return Boolean(url && apiKey);
}
