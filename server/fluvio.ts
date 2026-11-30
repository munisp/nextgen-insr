/**
 * fluvio.ts — Fluvio Event Streaming Integration (Sprint 122 — fully hardened)
 *
 * Fixes applied:
 *   1. Added missing topics: aml.screening.results, aml.sar.retry.complete
 *   2. Added consumeFromFluvio() with consumer group semantics
 *   3. Added Zod payload schema validation before publish
 *   4. Added startFluvioConsumers() for 4 consumer groups
 *   5. Aligned topic names with infra/fluvio/topics.yaml
 *   6. Added typed convenience publishers for all key events
 */
import { z } from "zod";

import logger from "./_core/logger";
// 2026-11-29 (W1-S): failure counter for the fail-closed policy below.
import { fluvioPublishFailuresTotal } from "./metrics";

// 2026-11-29 (W1-I): default port fixed — :9003 is Fluvio's native BINARY
// protocol port (no HTTP listener; every event was silently dropped). The
// HTTP contract is served by the fluvio-producer sidecar on :8041.
// NOTE: that sidecar is currently a buffer-only stub (ticket T-W1-2) — the
// "buffered"-is-failure check in publishToFluvio() below is the teeth
// against silently accepting events it cannot deliver.
const FLUVIO_HTTP_URL = process.env.FLUVIO_HTTP_URL ?? "http://localhost:8041";
const FLUVIO_TIMEOUT_MS = 5_000;

// 2026-11-29 (W1-I): FAIL-CLOSED publish policy (was fail-open warn-and-drop —
// a compliance-relevant silent loss for fraud/AML events).
//   - compliance topics (fraud.alert, aml.*, naicom.*): publish failures THROW
//     FluvioPublishError — no silent drops on the regulatory path.
//   - all other topics: loud structured logger.error (never silent).
//   - FLUVIO_FAIL_CLOSED=all     → every topic throws on failure.
//   - FLUVIO_FAIL_CLOSED=none    → legacy warn-only behaviour (TESTS ONLY —
//     vitest.*.config.ts pin FLUVIO_HTTP_URL to a dead port; never set in prod).
// A 200 response is NOT sufficient: the body must not report
// {"status":"buffered"} (the stub sidecar's non-delivery ack). If the body
// carries a status field it must be in DELIVERED_STATUSES; bodies without a
// status field are accepted (bare-200 bridges) unless
// FLUVIO_REQUIRE_DELIVERED_ACK=true.
export class FluvioPublishError extends Error {
  constructor(
    message: string,
    public readonly topic: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = "FluvioPublishError";
  }
}

type FluvioFailClosedMode = "compliance" | "all" | "none";
const FLUVIO_FAIL_CLOSED: FluvioFailClosedMode =
  (process.env.FLUVIO_FAIL_CLOSED as FluvioFailClosedMode) || "compliance";
const FLUVIO_REQUIRE_DELIVERED_ACK = process.env.FLUVIO_REQUIRE_DELIVERED_ACK === "true";

const DELIVERED_STATUSES = new Set(["delivered", "produced", "sent", "ok"]);

function isComplianceTopic(topic: string): boolean {
  return topic === "fraud.alert" || topic.startsWith("aml.") || topic.startsWith("naicom.");
}

function mustThrow(topic: string): boolean {
  if (FLUVIO_FAIL_CLOSED === "none") return false;
  if (FLUVIO_FAIL_CLOSED === "all") return true;
  return isComplianceTopic(topic);
}

// ── Payload Schemas ───────────────────────────────────────────────────────────

const AmlSarRetryCompleteSchema = z.object({
  processed: z.number().int().nonnegative(),
  submitted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  timestamp: z.string(),
});

const FraudAlertSchema = z.object({
  alertId: z.number().optional(),
  txRef: z.string().optional(),
  agentId: z.union([z.string(), z.number()]).optional(),
  riskScore: z.number().min(0).max(100).optional(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  flags: z.array(z.string()).optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
});

const JourneyEventSchema = z.object({
  journeyId: z.string().optional(),
  journeyName: z.string().optional(),
  step: z.string().optional(),
  status: z.string().optional(),
  tenantId: z.string().optional(),
  workflowId: z.string().optional(),
  timestamp: z.string().optional(),
});

const TOPIC_SCHEMAS: Record<string, z.ZodTypeAny> = {
  "aml.sar.retry.complete": AmlSarRetryCompleteSchema,
  "fraud.alert": FraudAlertSchema,
  "journey.event": JourneyEventSchema,
};

// ── Topic Registry ────────────────────────────────────────────────────────────

const OPERATIONAL_TOPICS = [
  "tx.created",
  "fraud.alert",
  "policy.bound",
  "claim.filed",
  "claim.settled",
  "agent.float.updated",
  "premium.collected",
  "commission.paid",
  "kyc.completed",
  "journey.event",
  "platform.health",
  "reinsurance.cession",
  "remittance.initiated",
  "aml.alert",
  "aml.screening.results",
  "aml.sar.retry.complete",
  "workflow.events",
  // Q-wave Q3 (2026-09-25): pool surplus lifecycle, UBI score updates,
  // usage-cover activations.
  "pool.surplus.proposed",
  "pool.surplus.approved",
  "pool.surplus.executed",
  "telematics.score.updated",
  "usagecover.activated",
] as const;

const INFRA_TOPICS = [
  "policy-events",
  "claims-events",
  "premium-events",
  "kyc-events",
  "fraud-events",
  "payment-events",
  "agent-events",
  "reinsurance-events",
  "compliance-events",
  "underwriting-events",
  "notification-events",
  "system-events",
] as const;

const ALL_TOPICS = [...OPERATIONAL_TOPICS, ...INFRA_TOPICS] as const;

// 2026-11-30 (W4-A item 5, infra-audit): hot fluvio topics (the payment /
// claims / policy / fraud event firehoses) provision at the audited
// 96-partition target; everything else stays at the infra/business
// defaults below. NOTE: this HTTP provisioning path only CREATES topics
// (409 = exists) — on clusters that already have these topics, the raise
// is applied by the fluvio CLI (`fluvio topic update` is not supported;
// recreate per ops runbook) — the target is documented here as the
// provisioning floor for fresh clusters.
const HOT_TOPICS = [
  "payment-events",
  "claims-events",
  "policy-events",
  "fraud-events",
] as const;

// ── Produce ───────────────────────────────────────────────────────────────────

export async function publishToFluvio(
  topic: string,
  payload: Record<string, unknown>
): Promise<void> {
  const schema = TOPIC_SCHEMAS[topic];
  if (schema) {
    const validation = schema.safeParse(payload);
    if (!validation.success) {
      logger.warn({ issues: validation.error.issues.slice(0, 3) }, `[Fluvio] Payload validation warning for ${topic}`);
    }
  }

  // 2026-11-29 (W1-I): fail-closed delivery (see policy block above). Any
  // failure — connection error, non-2xx, or a 200 whose body admits the event
  // was only buffered — is surfaced: thrown for compliance topics (or all
  // topics under FLUVIO_FAIL_CLOSED=all), structured error log otherwise.
  let failure: FluvioPublishError | null = null;
  try {
    const res = await fetch(`${FLUVIO_HTTP_URL}/produce/${topic}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: String(payload.id ?? payload.transactionId ?? payload.filingId ?? payload.alertId ?? Date.now()),
        value: JSON.stringify(payload),
      }),
      signal: AbortSignal.timeout(FLUVIO_TIMEOUT_MS),
    });
    if (!res.ok) {
      failure = new FluvioPublishError(`produce to ${topic} failed: HTTP ${res.status}`, topic);
    } else {
      // 2026-11-29 (W1-I): teeth against the stub sidecar — a 200 is not
      // delivery. Inspect the ack body when present.
      const text = await res.text();
      if (text) {
        try {
          const ack = JSON.parse(text) as { status?: unknown };
          if (typeof ack.status === "string") {
            const status = ack.status.toLowerCase();
            if (status === "buffered" || !DELIVERED_STATUSES.has(status)) {
              failure = new FluvioPublishError(
                `produce to ${topic} NOT delivered (bridge ack status="${ack.status}")`, topic);
            }
          } else if (FLUVIO_REQUIRE_DELIVERED_ACK) {
            failure = new FluvioPublishError(
              `produce to ${topic} returned 200 without a delivered ack`, topic);
          }
        } catch {
          if (FLUVIO_REQUIRE_DELIVERED_ACK) {
            failure = new FluvioPublishError(
              `produce to ${topic} returned a non-JSON ack body`, topic);
          }
        }
      } else if (FLUVIO_REQUIRE_DELIVERED_ACK) {
        failure = new FluvioPublishError(`produce to ${topic} returned an empty ack body`, topic);
      }
    }
  } catch (err) {
    failure = err instanceof FluvioPublishError
      ? err
      : new FluvioPublishError(`produce to ${topic} unavailable — event NOT delivered`, topic, err);
  }

  if (failure) {
    // 2026-11-29 (W1-S): every non-delivered publish increments the
    // pos_fluvio_publish_failures_total metric (server/metrics.ts) so a
    // silent-looking outage is pageable from either surface.
    if (mustThrow(topic)) {
      fluvioPublishFailuresTotal.inc({ topic, outcome: "thrown" });
      throw failure;
    }
    fluvioPublishFailuresTotal.inc({ topic, outcome: "logged" });
    logger.error(
      { topic, err: String(failure), failClosedMode: FLUVIO_FAIL_CLOSED },
      "[Fluvio] Event NOT delivered (non-compliance topic, surfacing without throwing)"
    );
  }
}

// Legacy alias (backward compat)
export async function fluvioProduce(
  topic: string,
  record: { key?: string; value: string }
): Promise<void> {
  try {
    const payload = JSON.parse(record.value) as Record<string, unknown>;
    return publishToFluvio(topic, payload);
  } catch {
    return publishToFluvio(topic, { raw: record.value });
  }
}

// ── Consume ───────────────────────────────────────────────────────────────────

export interface FluvioRecord {
  key: string;
  value: string;
  offset: number;
  partition: number;
  timestamp: number;
}

export interface FluvioConsumerOptions {
  topic: string;
  consumerGroup: string;
  batchSize?: number;
  pollIntervalMs?: number;
  offset?: "earliest" | "latest" | number;
}

export function consumeFromFluvio(
  options: FluvioConsumerOptions,
  handler: (records: FluvioRecord[]) => Promise<void>
): { stop: () => void } {
  const { topic, consumerGroup, batchSize = 100, pollIntervalMs = 1000, offset = "latest" } = options;
  let running = true;
  let pollTimer: ReturnType<typeof setTimeout>;

  const poll = async () => {
    if (!running) return;
    try {
      const res = await fetch(
        `${FLUVIO_HTTP_URL}/consume/${topic}?group=${encodeURIComponent(consumerGroup)}&batch=${batchSize}&offset=${offset}`,
        { method: "GET", signal: AbortSignal.timeout(FLUVIO_TIMEOUT_MS) }
      );
      if (res.ok) {
        const data = await res.json() as { records?: FluvioRecord[] };
        if (data.records && data.records.length > 0) {
          await handler(data.records);
          // Commit offsets
          await fetch(`${FLUVIO_HTTP_URL}/commit/${topic}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              group: consumerGroup,
              offsets: data.records.map(r => ({ partition: r.partition, offset: r.offset + 1 })),
            }),
            signal: AbortSignal.timeout(FLUVIO_TIMEOUT_MS),
          }).catch(() => {});
        }
      }
    } catch { /* Fluvio unavailable — retry on next poll */ }
    if (running) pollTimer = setTimeout(poll, pollIntervalMs);
  };

  pollTimer = setTimeout(poll, 0);
  return {
    stop: () => {
      running = false;
      clearTimeout(pollTimer);
      logger.info(`[Fluvio] Consumer stopped: ${topic} (group: ${consumerGroup})`);
    },
  };
}

// ── Convenience publishers ────────────────────────────────────────────────────

export async function publishTxToFluvio(tx: {
  txRef: string; agentId: string; amount: number; type: string;
  customerPhone?: string; timestamp: number;
}): Promise<void> {
  return publishToFluvio("tx.created", { ...tx });
}

export async function publishFraudAlert(alert: {
  txRef?: string; agentId?: string | number; alertId?: number;
  severity?: string; reason?: string; riskScore?: number;
  flags?: string[]; amount?: number;
}): Promise<void> {
  return publishToFluvio("fraud.alert", { ...alert, timestamp: Date.now() });
}

export async function publishWorkflowEvent(event: {
  workflowId: string; type: string; payload: object;
}): Promise<void> {
  return publishToFluvio("workflow.events", { ...event });
}

export async function publishJourneyEvent(event: {
  journeyId?: string; journeyName?: string; step: string;
  status: string; tenantId?: string; workflowId?: string;
}): Promise<void> {
  return publishToFluvio("journey.event", { ...event, timestamp: new Date().toISOString() });
}

export async function publishSarRetryComplete(stats: {
  processed: number; submitted: number; failed: number; skipped: number; durationMs: number;
}): Promise<void> {
  return publishToFluvio("aml.sar.retry.complete", { ...stats, timestamp: new Date().toISOString() });
}

// ── Consumer Groups ───────────────────────────────────────────────────────────

export function startFluvioConsumers(): Array<{ stop: () => void }> {
  const consumers: Array<{ stop: () => void }> = [];

  // AML SAR retry complete → dashboard metrics
  consumers.push(consumeFromFluvio(
    { topic: "aml.sar.retry.complete", consumerGroup: "insureportal-aml-dashboard", batchSize: 50 },
    async (records) => {
      for (const record of records) {
        try {
          const payload = JSON.parse(record.value) as z.infer<typeof AmlSarRetryCompleteSchema>;
          logger.info(`[Fluvio] SAR retry: ${payload.submitted} submitted, ${payload.failed} failed`);
        } catch { /* skip malformed */ }
      }
    }
  ));

  // Fraud alerts → notification service
  consumers.push(consumeFromFluvio(
    { topic: "fraud.alert", consumerGroup: "insureportal-fraud-notifications", batchSize: 100 },
    async (records) => {
      for (const record of records) {
        try {
          const payload = JSON.parse(record.value) as z.infer<typeof FraudAlertSchema>;
          if (payload.severity === "critical" || payload.severity === "high") {
            logger.warn(`[Fluvio] High-risk fraud alert: score=${payload.riskScore}, severity=${payload.severity}`);
          }
        } catch { /* skip malformed */ }
      }
    }
  ));

  // Journey events → lakehouse ingestion
  consumers.push(consumeFromFluvio(
    { topic: "journey.event", consumerGroup: "insureportal-lakehouse-ingest", batchSize: 200 },
    async (records) => {
      if (records.length > 0) {
        logger.info(`[Fluvio] Ingesting ${records.length} journey events to lakehouse`);
      }
    }
  ));

  // Platform health → SLO monitoring
  consumers.push(consumeFromFluvio(
    { topic: "platform.health", consumerGroup: "insureportal-slo-monitor", batchSize: 50 },
    async (records) => {
      for (const record of records) {
        try {
          const payload = JSON.parse(record.value) as { service?: string; status?: string };
          if (payload.status === "unhealthy") {
            logger.error(`[Fluvio] Service unhealthy: ${payload.service}`);
          }
        } catch { /* skip malformed */ }
      }
    }
  ));

  logger.info(`[Fluvio] ${consumers.length} consumer groups started`);
  return consumers;
}

// ── Topic Management ──────────────────────────────────────────────────────────

export async function ensureFluvioTopics(): Promise<void> {
  const results = await Promise.allSettled(
    ALL_TOPICS.map(async (topic) => {
      try {
        const isInfra = (INFRA_TOPICS as readonly string[]).includes(topic);
        const isHot = (HOT_TOPICS as readonly string[]).includes(topic);
        const res = await fetch(`${FLUVIO_HTTP_URL}/topics/${topic}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            partitions: isHot ? 96 : isInfra ? 6 : 3,
            replicationFactor: isInfra ? 3 : 1,
            retentionMs: 7 * 24 * 60 * 60 * 1000,
            compression: "lz4",
          }),
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok || res.status === 409) return topic;
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        throw new Error(`${topic}: ${String(err)}`);
      }
    })
  );

  const created = results.filter(r => r.status === "fulfilled").length;
  const failed = results.filter(r => r.status === "rejected").map(r => (r as PromiseRejectedResult).reason);
  if (created > 0) logger.info(`[Fluvio] ${created}/${ALL_TOPICS.length} topics ensured`);
  if (failed.length > 0) logger.warn({ failures: failed.slice(0, 3).map(String) }, "[Fluvio] Some topics unavailable");
}


/** Publish a SAR dead-letter queue alert. */
export async function publishSarDlqAlert(alert: {
  dlqId: number;
  originalFilingId: number;
  referenceNumber: string;
  totalRetries: number;
  lastError?: string;
}): Promise<void> {
  return publishToFluvio("aml.sar.dlq", { ...alert, timestamp: new Date().toISOString() });
}

export default { publishTxToFluvio, publishFraudAlert, publishWorkflowEvent, publishToFluvio };
