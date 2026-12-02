import { describe, it, expect } from "vitest";
import {
  queueReducer,
  calculateBackoff,
  computeQueueHash,
  type QueueState,
  type QueueRecord,
} from "../offlineQueue";

/**
 * 2026-12-02 W18: Offline queue reducer + backoff + hash tests.
 * Pure reducer tests — no IndexedDB or DOM required.
 */

function makeRecord(
  id: string,
  status: QueueRecord["status"] = "queued",
  hash = "abc123"
): QueueRecord {
  return {
    id,
    store: "mutations",
    status,
    priority: "normal",
    retryCount: 0,
    maxRetries: 10,
    createdAt: Date.now(),
    hash,
    payload: {
      endpoint: "/api/test",
      method: "POST",
      body: { test: true },
    },
  };
}

describe("queueReducer", () => {
  it("should enqueue a record", () => {
    const state: QueueState = { records: [] };
    const record = makeRecord("r1");
    const next = queueReducer(state, { type: "ENQUEUE", record });
    expect(next.records).toHaveLength(1);
    expect(next.records[0].id).toBe("r1");
  });

  it("should replace existing record with same hash on ENQUEUE_OR_REPLACE", () => {
    const state: QueueState = { records: [makeRecord("r1", "queued", "hash_a")] };
    const replacement = makeRecord("r2", "queued", "hash_a");
    const next = queueReducer(state, { type: "ENQUEUE_OR_REPLACE", record: replacement });
    expect(next.records).toHaveLength(1);
    expect(next.records[0].id).toBe("r1"); // id preserved
    expect(next.records[0].hash).toBe("hash_a");
  });

  it("should append new record on ENQUEUE_OR_REPLACE when hash differs", () => {
    const state: QueueState = { records: [makeRecord("r1", "queued", "hash_a")] };
    const newRecord = makeRecord("r2", "queued", "hash_b");
    const next = queueReducer(state, { type: "ENQUEUE_OR_REPLACE", record: newRecord });
    expect(next.records).toHaveLength(2);
  });

  it("should update status and increment retry on sync start", () => {
    const state: QueueState = { records: [makeRecord("r1")] };
    const next = queueReducer(state, { type: "SYNC_START", ids: ["r1"] });
    expect(next.records[0].status).toBe("syncing");
    expect(next.records[0].retryCount).toBe(1);
    expect(next.records[0].lastAttempt).toBeGreaterThan(0);
  });

  it("should mark records as synced on success", () => {
    const state: QueueState = { records: [makeRecord("r1", "syncing")] };
    const next = queueReducer(state, { type: "SYNC_SUCCESS", ids: ["r1"] });
    expect(next.records[0].status).toBe("synced");
  });

  it("should mark records as failed on failure with error message", () => {
    const state: QueueState = { records: [makeRecord("r1", "syncing")] };
    const next = queueReducer(state, {
      type: "SYNC_FAILURE",
      ids: ["r1"],
      errorMessage: "Network timeout",
    });
    expect(next.records[0].status).toBe("failed");
    expect(next.records[0].errorMessage).toBe("Network timeout");
  });

  it("should remove a record by id", () => {
    const state: QueueState = { records: [makeRecord("r1"), makeRecord("r2")] };
    const next = queueReducer(state, { type: "REMOVE", id: "r1" });
    expect(next.records).toHaveLength(1);
    expect(next.records[0].id).toBe("r2");
  });

  it("should only affect targeted records on batch sync start", () => {
    const state: QueueState = {
      records: [makeRecord("r1"), makeRecord("r2")],
    };
    const next = queueReducer(state, { type: "SYNC_START", ids: ["r1"] });
    expect(next.records[0].status).toBe("syncing");
    expect(next.records[1].status).toBe("queued");
  });
});

describe("calculateBackoff", () => {
  it("should increase with retry count", () => {
    const b0 = calculateBackoff(0);
    const b1 = calculateBackoff(1);
    const b2 = calculateBackoff(2);
    expect(b1).toBeGreaterThan(b0);
    expect(b2).toBeGreaterThan(b1);
  });

  it("should not exceed maxMs", () => {
    const b10 = calculateBackoff(10, 1000, 30000);
    expect(b10).toBeLessThanOrEqual(30000);
  });

  it("should add jitter", () => {
    const values = Array.from({ length: 20 }, () => calculateBackoff(2));
    const unique = new Set(values);
    expect(unique.size).toBeGreaterThan(1);
  });
});

describe("computeQueueHash", () => {
  it("should return a 16-char hex string", async () => {
    const hash = await computeQueueHash({ test: true });
    expect(hash).toMatch(/^[a-f0-9]{16}$/);
  });

  it("should be deterministic for identical payloads", async () => {
    const payload = { a: 1, b: "two" };
    const h1 = await computeQueueHash(payload);
    const h2 = await computeQueueHash(payload);
    expect(h1).toBe(h2);
  });

  it("should differ for different payloads", async () => {
    const h1 = await computeQueueHash({ a: 1 });
    const h2 = await computeQueueHash({ a: 2 });
    expect(h1).not.toBe(h2);
  });

  it("should be stable regardless of key order", async () => {
    const h1 = await computeQueueHash({ b: 2, a: 1 });
    const h2 = await computeQueueHash({ a: 1, b: 2 });
    expect(h1).toBe(h2);
  });

  it("should produce same hash for identical fnol payloads", async () => {
    const payload = {
      policyId: 42,
      claimType: "Motor",
      incidentDate: "2026-12-01",
      claimedAmount: 50000,
      incidentDescription: "Collision",
      documentKeys: ["key1", "key2"],
    };
    const h1 = await computeQueueHash(payload);
    const h2 = await computeQueueHash(payload);
    expect(h1).toBe(h2);
  });
});
