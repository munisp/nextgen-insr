/**
 * gnnFraudClient.ts — GNN Fraud Scoring gRPC client (claims handoff contract).
 * 2026-12-02 W17-B
 *
 * W15 owns claims-flow wiring. This module delivers the client + contract.
 * DO NOT edit claims routers, memberClaimsAi, stpAutoDecision, publicAdvisor,
 * autopay/outbox, dashboard/declinature, or client pages.
 *
 * FAIL-CLOSED: UNAVAILABLE when service down — never fabricated scores.
 * Timeout: 600ms default (tunable via GNN_FRAUD_TIMEOUT_MS).
 * Degrade flag: when GNN_FRAUD_DEGRADE=true, timeouts return UNAVAILABLE
 * with degrade=true signal so callers can route to human review.
 *
 * BI-DIRECTIONAL:
 *   - GNN→FalkorDB: scores written back as node properties.
 *   - FalkorDB→GNN: subgraphs exported directly from graph store.
 */

import { TRPCError } from "@trpc/server";

export interface GNNScoreInput {
  entityRefs: string[];
  tenantId: string;
  modelVersion?: string;
}

export interface GNNScoreResult {
  fraudScore: number;
  modelVersion: string;
  scoredAt: string;
  confidenceLower: number;
  confidenceUpper: number;
  status: string;
  /** If true, caller should route to human review (degrade-never-block). */
  degraded: boolean;
}

function config() {
  const url = process.env.GNN_FRAUD_SERVICE_URL ?? "http://localhost:8200";
  const timeoutMs = parseInt(process.env.GNN_FRAUD_TIMEOUT_MS ?? "", 10);
  const degrade = process.env.GNN_FRAUD_DEGRADE === "true";
  return {
    url: url.replace(/\/+$/, ""),
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 600,
    degrade,
  };
}

/**
 * Score a set of entity references via the GNN fraud service.
 * Fail-closed UNAVAILABLE — never returns a fabricated score.
 * 2026-12-02 W17-B: degrade-never-block for AI enrichment. No fraud score
 * → human review, NOT auto-decline, NOT blocked filing.
 */
export async function gnnFraudScore(input: GNNScoreInput): Promise<GNNScoreResult> {
  const cfg = config();

  let resp: Response;
  try {
    resp = await fetch(`${cfg.url}/score`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entity_refs: input.entityRefs,
        tenant_id: input.tenantId,
        model_version: input.modelVersion ?? "",
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && /timeout|timed out|fetch failed|ECONNREFUSED/i.test(err.message);
    if (cfg.degrade && isTimeout) {
      // Degrade signal: caller routes to human review
      return {
        fraudScore: 0,
        modelVersion: "degraded",
        scoredAt: new Date().toISOString(),
        confidenceLower: 0,
        confidenceUpper: 0,
        status: "DEGRADED",
        degraded: true,
      };
    }
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `gnn_fraud_unavailable: could not reach GNN fraud service (${err instanceof Error ? err.message : String(err)})`,
    });
  }

  if (!resp.ok) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `gnn_fraud_unavailable: GNN fraud service returned HTTP ${resp.status}`,
    });
  }

  let payload: unknown;
  try {
    payload = await resp.json();
  } catch {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "gnn_fraud_unavailable: GNN fraud service returned non-JSON",
    });
  }

  const p = payload as Record<string, unknown>;
  const fraudScore = typeof p.fraud_score === "number" ? p.fraud_score : Number(p.fraud_score ?? NaN);
  if (Number.isNaN(fraudScore)) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "gnn_fraud_unavailable: malformed response (no fraud_score)",
    });
  }

  return {
    fraudScore,
    modelVersion: String(p.model_version ?? "unknown"),
    scoredAt: String(p.scored_at ?? new Date().toISOString()),
    confidenceLower: Number(p.confidence_lower ?? 0),
    confidenceUpper: Number(p.confidence_upper ?? 1),
    status: String(p.status ?? "ok"),
    degraded: false,
  };
}

/** Export subgraph from FalkorDB via GNN service (FalkorDB→GNN). */
export async function gnnExportSubgraph(
  tenantId: string,
  entityRefs: string[],
  hopRadius?: number
): Promise<Record<string, unknown>> {
  const cfg = config();
  let resp: Response;
  try {
    resp = await fetch(`${cfg.url}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant_id: tenantId,
        entity_refs: entityRefs,
        hop_radius: hopRadius ?? 2,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `gnn_fraud_unavailable: export failed (${err instanceof Error ? err.message : String(err)})`,
    });
  }
  if (!resp.ok) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `gnn_fraud_unavailable: export returned HTTP ${resp.status}`,
    });
  }
  return (await resp.json()) as Record<string, unknown>;
}

/** Health probe. */
export async function gnnFraudHealth(): Promise<{ status: string; modelVersion: string }> {
  const cfg = config();
  try {
    const resp = await fetch(`${cfg.url}/health`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return { status: "down", modelVersion: "unknown" };
    const data = (await resp.json()) as Record<string, unknown>;
    return {
      status: String(data.status ?? "unknown"),
      modelVersion: String(data.model_version ?? "unknown"),
    };
  } catch {
    return { status: "down", modelVersion: "unknown" };
  }
}
