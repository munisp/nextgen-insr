// @ts-check
/**
 * sidecarBridge.ts — Unified client for Rust, Go, and Python sidecars.
 *
 * Provides typed wrappers for all sidecar endpoints with graceful fallback
 * when sidecars are unreachable (logs warning, returns safe defaults).
 *
 * Ports (configurable via env):
 *   Rust  → RUST_BRIDGE_URL  (default http://localhost:9100)
 *   Go    → GO_LEDGER_URL    (default http://localhost:9200)
 *
 * 2026-11-30 (W2-E, mock-tier decommission): the Python leg (pythonML,
 * PYTHON_ML_URL → python-ml-engine) is REMOVED. python-ml-engine was
 * mock-tier (hand-tuned weights with fabricated training provenance) and
 * had zero consumers of ctx.sidecars.ml / runCompliancePipeline; its one
 * live caller (fraudDetection.ts predictWithML) was removed with it. Real
 * claim-level fraud scoring lives in ai-ml-platform (inference/api_server.py
 * /score/fraud, routed via server/routers/mlScoringService.ts).
 */
import { logger } from "../_core/logger";

const RUST_URL = process.env.RUST_BRIDGE_URL ?? "http://localhost:9100";
const GO_URL = process.env.GO_LEDGER_URL ?? "http://localhost:9200";

// ── Helpers ──────────────────────────────────────────────────────────────────

async function sidecarPost<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  fallback: T
): Promise<T> {
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      { service: "sidecar", baseUrl, path, error: message },
      `[sidecarBridge] ${baseUrl}${path} unreachable: ${message}`
    );
    return fallback;
  }
}

async function sidecarGet<T>(
  baseUrl: string,
  path: string,
  fallback: T
): Promise<T> {
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      { service: "sidecar", baseUrl, path, error: message },
      `[sidecarBridge] ${baseUrl}${path} unreachable: ${message}`
    );
    return fallback;
  }
}

// ── Rust Sidecar (Kafka, Redis, Event Bus, Sanitization) ─────────────────

export const rustBridge = {
  /** Publish event to Kafka topic */
  kafkaPublish: (topic: string, key: string, payload: unknown) =>
    sidecarPost(
      RUST_URL,
      "/kafka/publish",
      { topic, key, payload },
      { status: "fallback" }
    ),

  /** Cache get */
  cacheGet: (key: string) =>
    sidecarGet(RUST_URL, `/cache/get?key=${encodeURIComponent(key)}`, null),

  /** Cache set */
  cacheSet: (key: string, value: unknown, ttlSec?: number) =>
    sidecarPost(
      RUST_URL,
      "/cache/set",
      { key, value, ttl_seconds: ttlSec ?? 300 },
      { status: "fallback" }
    ),

  /** Rate limit check */
  rateLimit: (key: string, maxRequests: number, windowSec: number) =>
    sidecarPost(
      RUST_URL,
      "/rate-limit/check",
      { key, max_requests: maxRequests, window_seconds: windowSec },
      { allowed: true, remaining: maxRequests }
    ),

  /** Input sanitization */
  sanitize: (input: string, context: string = "html") =>
    sidecarPost(
      RUST_URL,
      "/sanitize",
      { input, context },
      { safe: true, sanitized: input, threats: [] }
    ),

  /** Audit log */
  auditLog: (
    userId: string,
    action: string,
    resource: string,
    details?: unknown
  ) =>
    sidecarPost(
      RUST_URL,
      "/audit/log",
      { user_id: userId, action, resource, details },
      { status: "fallback" }
    ),

  /** Webhook signature verification */
  verifyWebhook: (payload: string, signature: string, secret: string) =>
    sidecarPost(
      RUST_URL,
      "/webhook/verify",
      { payload, signature, secret },
      { valid: false }
    ),

  /** Health check */
  health: () => sidecarGet(RUST_URL, "/health", { status: "unreachable" }),

  /** Stats */
  stats: () => sidecarGet(RUST_URL, "/stats", {}),
};

// ── Go Sidecar (Ledger, Settlement, Reconciliation) ──────────────────────

export const goLedger = {
  /** Create a double-entry transfer */
  transfer: (
    debitAccountId: string,
    creditAccountId: string,
    amount: number,
    currency = "NGN",
    metadata?: unknown
  ) =>
    sidecarPost(
      GO_URL,
      "/transfer",
      {
        debit_account_id: debitAccountId,
        credit_account_id: creditAccountId,
        amount,
        currency,
        metadata,
      },
      { status: "fallback" }
    ),

  /** Batch transfers */
  batchTransfer: (
    entries: Array<{
      debit_account_id: string;
      credit_account_id: string;
      amount: number;
      currency?: string;
    }>
  ) =>
    sidecarPost(GO_URL, "/transfer/batch", entries, {
      status: "fallback",
      count: 0,
    }),

  /** Get account balance */
  balance: (accountId: string) =>
    sidecarGet(GO_URL, `/balance?account_id=${encodeURIComponent(accountId)}`, {
      account_id: accountId,
      balance: 0,
      exists: false,
    }),

  /** Get all balances */
  allBalances: () =>
    sidecarGet(GO_URL, "/balances", { accounts: [], count: 0 }),

  /** Create settlement batch */
  settle: () =>
    sidecarPost(GO_URL, "/settlement/create", {}, { status: "fallback" }),

  /** Run reconciliation */
  reconcile: () =>
    sidecarPost(GO_URL, "/reconcile", {}, { status: "fallback" }),

  /** Transaction lifecycle transition */
  lifecycleTransition: (
    transactionId: string,
    newState: string,
    reason: string
  ) =>
    sidecarPost(
      GO_URL,
      "/lifecycle",
      { transaction_id: transactionId, new_state: newState, reason },
      { status: "fallback" }
    ),

  /** Get transaction lifecycle */
  lifecycleGet: (transactionId: string) =>
    sidecarGet(
      GO_URL,
      `/lifecycle?transaction_id=${encodeURIComponent(transactionId)}`,
      null
    ),

  /** Aggregated health check (all services) */
  healthAggregate: () =>
    sidecarGet(GO_URL, "/health/aggregate", {
      overall: "unknown",
      services: [],
    }),

  /** Signature verification */
  verifySignature: (payload: string, signature: string, secret: string) =>
    sidecarPost(
      GO_URL,
      "/signature/verify",
      { payload, signature, secret },
      { valid: false }
    ),

  /** Health */
  health: () => sidecarGet(GO_URL, "/health", { status: "unreachable" }),

  /** Stats */
  stats: () => sidecarGet(GO_URL, "/stats", {}),
};

// ── Convenience: Emit event to all relevant sidecars ─────────────────────

export async function emitTransactionEvent(
  event: string,
  data: {
    transactionId: string;
    amount: number;
    agentId: string;
    debitAccount: string;
    creditAccount: string;
    currency?: string;
    userId?: string;
    metadata?: unknown;
  }
) {
  const [kafkaResult, ledgerResult] = await Promise.allSettled([
      // 1. Publish to Kafka (Rust)
      rustBridge.kafkaPublish(`pos.transactions.${event}`, data.agentId, {
        event,
        ...data,
        timestamp: Date.now(),
      }),
      // 2. Record in ledger (Go)
      goLedger.transfer(
        data.debitAccount,
        data.creditAccount,
        data.amount,
        data.currency ?? "NGN",
        data.metadata
      ),
    ]);

  // 2026-11-30 (W2-E): anomaly/fraud legs removed with the mock-tier
  // python-ml-engine — see header note.
  return {
    kafka: kafkaResult.status === "fulfilled" ? kafkaResult.value : null,
    ledger: ledgerResult.status === "fulfilled" ? ledgerResult.value : null,
  };
}

/** Audit + cache helper for read-heavy procedures */
export async function auditAndCache(
  userId: string,
  action: string,
  resource: string,
  cacheKey?: string,
  cacheTtl = 300
) {
  const results = await Promise.allSettled([
    rustBridge.auditLog(userId, action, resource),
    cacheKey ? rustBridge.cacheGet(cacheKey) : Promise.resolve(null),
  ]);
  return {
    auditLogged: results[0].status === "fulfilled",
    cachedValue: results[1].status === "fulfilled" ? results[1].value : null,
  };
}
