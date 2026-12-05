/**
 * mediaEvidenceClient.ts — 2026-12-05 (W50): client for the
 * media-evidence-mjepa embedding service. FAIL-CLOSED: missing
 * MEDIA_EVIDENCE_URL → throw MediaEvidenceNotConfiguredError (never a
 * fabricated embedding or score); non-2xx provider response →
 * MediaEvidenceError with status + truncated body; network errors propagate.
 */

export class MediaEvidenceNotConfiguredError extends Error {
  readonly code = "PRECONDITION_FAILED" as const;
  constructor() {
    super("MEDIA_EVIDENCE_URL is not configured (embedding service unreachable)");
  }
}

export class MediaEvidenceError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** Read service base URL from env; fail-closed. Pure. */
export function loadMediaEvidenceUrl(env: { MEDIA_EVIDENCE_URL?: string }): string {
  const url = (env.MEDIA_EVIDENCE_URL ?? "").trim();
  if (!url) throw new MediaEvidenceNotConfiguredError();
  return url.replace(/\/+$/, "");
}

/** POST JSON to the service; propagate provider errors honestly. */
export async function postMediaEvidence<T>(baseUrl: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 200);
    throw new MediaEvidenceError(res.status, `media-evidence ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

/** GET /health from the service; propagate errors honestly. */
export async function getMediaEvidenceHealth(baseUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/health`);
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 200);
    throw new MediaEvidenceError(res.status, `media-evidence /health failed (${res.status}): ${text}`);
  }
  return (await res.json()) as Record<string, unknown>;
}
