/**
 * kgqaClient.ts — EPR-KGQA TypeScript client.
 * 2026-12-02 W17-B
 *
 * Natural Language → Cypher over the insurance KG.
 * Fail-closed: UNAVAILABLE when KGQA service is down.
 * Degrade-never-block: no result → empty answer, NOT blocked filing.
 */

import { TRPCError } from "@trpc/server";

export interface KGQAQueryInput {
  question: string;
  tenantId: string;
  maxResults?: number;
}

export interface KGQAQueryResult {
  answer: string;
  cypherQuery: string;
  rowCount: number;
  latencyMs: number;
  modelVersion: string;
}

function config() {
  const url = process.env.KGQA_SERVICE_URL ?? "http://localhost:8201";
  return { url: url.replace(/\/+$/, "") };
}

/**
 * Query the insurance knowledge graph in natural language.
 * Fail-closed: throws TRPCError UNAVAILABLE when service down.
 * 2026-12-02 W17-B: degrade-never-block — no answer does NOT block filing.
 */
export async function kgqaQuery(input: KGQAQueryInput): Promise<KGQAQueryResult> {
  const { url } = config();

  let resp: Response;
  try {
    resp = await fetch(`${url}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: input.question,
        tenant_id: input.tenantId,
        max_results: input.maxResults ?? 100,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `kgqa_unavailable: could not reach KGQA service (${err instanceof Error ? err.message : String(err)})`,
    });
  }

  if (!resp.ok) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `kgqa_unavailable: KGQA service returned HTTP ${resp.status}`,
    });
  }

  let payload: unknown;
  try {
    payload = await resp.json();
  } catch {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "kgqa_unavailable: KGQA service returned non-JSON",
    });
  }

  const p = payload as Record<string, unknown>;
  if (typeof p.answer !== "string") {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "kgqa_unavailable: malformed response (no answer field)",
    });
  }

  return {
    answer: p.answer,
    cypherQuery: String(p.cypher_query ?? ""),
    rowCount: Number(p.row_count ?? 0),
    latencyMs: Number(p.latency_ms ?? 0),
    modelVersion: String(p.model_version ?? "unknown"),
  };
}

/** HTTP health probe for KGQA service. */
export async function kgqaHealth(): Promise<{ status: string }> {
  const { url } = config();
  try {
    const resp = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return { status: "down" };
    const data = (await resp.json()) as Record<string, unknown>;
    return { status: String(data.status ?? "unknown") };
  } catch {
    return { status: "down" };
  }
}
