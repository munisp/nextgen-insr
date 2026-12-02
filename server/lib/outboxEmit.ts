import { randomUUID } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { outboxMessages } from "../../drizzle/schema.enhancements";
import { logger } from "../_core/logger";
type Schema = Record<string, unknown>;
type DbOrTx = Pick<NodePgDatabase<Schema>, "insert">;
const PRODUCING_SERVICE = "insureportal-trpc";
const SCHEMA_VERSION = "1";
export interface OutboxEventIntent {
  aggregateId: string; aggregateType: string; eventType: string; topic: string;
  payload: Record<string, unknown>; correlationId?: string;
}
export async function enqueueOutboxEvent(db: DbOrTx, intent: OutboxEventIntent): Promise<void> {
  try {
    await db.insert(outboxMessages).values({
      aggregateId: intent.aggregateId, aggregateType: intent.aggregateType,
      eventType: intent.eventType, topic: intent.topic, payload: intent.payload,
      headers: { producing_service: PRODUCING_SERVICE, schema_version: SCHEMA_VERSION, correlation_id: intent.correlationId ?? randomUUID() },
      status: "pending", attempts: 0, maxAttempts: 5,
    });
  } catch (err) {
    logger.error(`[OutboxEmit] enqueue failed (${intent.eventType} / ${intent.aggregateId}): ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}
export async function enqueueOutboxEventBestEffort(db: DbOrTx, intent: OutboxEventIntent): Promise<void> {
  try { await enqueueOutboxEvent(db, intent); }
  catch { logger.warn(`[OutboxEmit] best-effort dropped (${intent.eventType} / ${intent.aggregateId})`); }
}
