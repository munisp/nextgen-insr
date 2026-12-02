/**
 * client/src/lib/offlineQueue.ts
 * 2026-12-02 W18: Unified offline queue — single IndexedDB `insure_offline_v2`
 * Replaces 3 legacy queues (insureportal_offline_queue, pos_offline_queue,
 * offline-queue) with typed stores and idempotent migration.
 *
 * Design: Reuses agent POS dual-queue patterns (priority sort, SHA-256
 * idempotency, exponential backoff with jitter, dead-letter guarantee).
 */

// ── Types ────────────────────────────────────────────────────────────────────

export type QueueRecordStatus = "queued" | "uploading" | "syncing" | "synced" | "failed";
export type QueueRecordPriority = "critical" | "high" | "normal" | "low";

export interface BaseQueueRecord {
  id: string;
  status: QueueRecordStatus;
  priority: QueueRecordPriority;
  retryCount: number;
  maxRetries: number;
  createdAt: number;
  lastAttempt?: number;
  errorMessage?: string;
  hash: string;
  /** Stable dedup key — reused across replays, sent to server as claims.dedupKey */
  clientDedupKey?: string;
}

export interface FnolDraftRecord extends BaseQueueRecord {
  store: "fnol_drafts";
  payload: {
    policyId: number;
    claimType: string;
    incidentDate: string;
    claimedAmount: number;
    incidentDescription: string;
    documentKeys: string[];
  };
}

export interface PhotoUploadRecord extends BaseQueueRecord {
  store: "photo_uploads";
  payload: {
    claimId?: number;
    draftId?: string;
    fileKey: string;
    compressedBase64: string;
    mimeType: string;
    capturedAt?: string;
  };
}

export interface MutationRecord extends BaseQueueRecord {
  store: "mutations";
  payload: {
    endpoint: string;
    method: "POST" | "PUT" | "PATCH" | "DELETE";
    body: unknown;
  };
}

export type QueueRecord = FnolDraftRecord | PhotoUploadRecord | MutationRecord;

export interface QueueStats {
  total: number;
  queued: number;
  uploading: number;
  syncing: number;
  synced: number;
  failed: number;
}

// ── IndexedDB Constants ──────────────────────────────────────────────────────

const DB_NAME = "insure_offline_v2";
const DB_VERSION = 1;

const STORES = ["fnol_drafts", "photo_uploads", "mutations"] as const;

// ── Legacy DB names for migration (read-only, non-destructive) ───────────────
const LEGACY_DBS = [
  { name: "insureportal_offline_queue", store: "transactions" },
  { name: "pos_offline_queue", store: "transactions" },
  { name: "offline-queue", store: "queue" },
];

// ── IndexedDB Helpers ────────────────────────────────────────────────────────

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const storeName of STORES) {
        if (!db.objectStoreNames.contains(storeName)) {
          const store = db.createObjectStore(storeName, { keyPath: "id" });
          store.createIndex("status", "status", { unique: false });
          store.createIndex("priority", "priority", { unique: false });
          store.createIndex("createdAt", "createdAt", { unique: false });
          store.createIndex("hash", "hash", { unique: false });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbPut<T extends QueueRecord>(storeName: string, record: T): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function dbGetAll<T extends QueueRecord>(storeName: string): Promise<T[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const request = tx.objectStore(storeName).getAll();
    request.onsuccess = () => {
      db.close();
      resolve(request.result as T[]);
    };
    request.onerror = () => {
      db.close();
      reject(request.error);
    };
  });
}

async function dbDelete(storeName: string, id: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

// ── Hash Computation ─────────────────────────────────────────────────────────

/** Deterministic JSON serialization for stable hashing */
function stableSerialize(obj: unknown): string {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return "[" + obj.map(stableSerialize).join(",") + "]";
  }
  const sortedKeys = Object.keys(obj as Record<string, unknown>).sort();
  const pairs = sortedKeys.map((k) => `"${k}":${stableSerialize((obj as Record<string, unknown>)[k])}`);
  return "{" + pairs.join(",") + "}";
}

export async function computeQueueHash(payload: unknown): Promise<string> {
  const json = stableSerialize(payload);
  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(json));
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .substring(0, 16);
}

// ── Backoff ──────────────────────────────────────────────────────────────────

export function calculateBackoff(
  retryCount: number,
  baseMs = 1000,
  maxMs = 60000
): number {
  const jitter = Math.random() * 1000;
  return Math.min(baseMs * Math.pow(2, retryCount) + jitter, maxMs);
}

// ── Migration (idempotent, read-only on legacy) ──────────────────────────────

let _migrated = false;

async function migrateLegacyQueue(): Promise<void> {
  if (_migrated) return;
  _migrated = true;

  for (const legacy of LEGACY_DBS) {
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(legacy.name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const tx = db.transaction(legacy.store, "readonly");
      const store = tx.objectStore(legacy.store);
      const allReq = store.getAll();

      await new Promise<void>((resolve, reject) => {
        allReq.onsuccess = async () => {
          const items = allReq.result as Array<Record<string, unknown>>;
          for (const item of items) {
            const existing = await dbGetAll("mutations");
            if (existing.some((r) => r.id === String(item.id))) continue;

            const record: MutationRecord = {
              id: String(item.id) || `legacy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              store: "mutations",
              status: (item.status as QueueRecordStatus) || "queued",
              priority: (item.priority as QueueRecordPriority) || "normal",
              retryCount: (item.retryCount as number) || 0,
              maxRetries: 10,
              createdAt: (item.createdAt as number) || (item.clientTimestamp as number) || Date.now(),
              lastAttempt: item.lastAttempt as number | undefined,
              errorMessage: item.errorMessage as string | undefined,
              hash: await computeQueueHash(item),
              payload: {
                endpoint: "/api/sync/push",
                method: "POST",
                body: item,
              },
            };
            await dbPut("mutations", record);
          }
          resolve();
        };
        allReq.onerror = () => reject(allReq.error);
      });

      db.close();
    } catch {
      // Legacy DB may not exist — ignore
    }
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate a stable client-side dedup key for a claim.
 * 2026-12-02 W18: deterministic SHA-256 of scoped fields — reused across replays.
 */
export async function generateClaimDedupKey(
  customerId: number,
  payload: FnolDraftRecord["payload"]
): Promise<string> {
  const seed = stableSerialize({
    customerId,
    policyId: payload.policyId,
    incidentDate: payload.incidentDate,
    claimType: payload.claimType,
    description: payload.incidentDescription,
    documentKeys: payload.documentKeys,
  });
  const encoder = new TextEncoder();
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(seed));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .substring(0, 32);
}

export async function enqueueFnolDraft(
  payload: FnolDraftRecord["payload"],
  priority: QueueRecordPriority = "high",
  clientDedupKey?: string
): Promise<FnolDraftRecord> {
  await migrateLegacyQueue();
  // Stable hash over payload ONLY (no random id) — same payload = same hash
  const hash = await computeQueueHash(payload);

  // Dedupe: if an identical payload is already queued, replace it (update timestamp)
  const existing = await dbGetAll<FnolDraftRecord>("fnol_drafts");
  const duplicate = existing.find((r) => r.hash === hash && (r.status === "queued" || r.status === "failed"));
  if (duplicate) {
    duplicate.createdAt = Date.now();
    duplicate.priority = priority;
    duplicate.clientDedupKey = clientDedupKey ?? duplicate.clientDedupKey;
    duplicate.payload = payload;
    await dbPut("fnol_drafts", duplicate);
    return duplicate;
  }

  const id = `fnol_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const record: FnolDraftRecord = {
    id,
    store: "fnol_drafts",
    status: "queued",
    priority,
    retryCount: 0,
    maxRetries: 10,
    createdAt: Date.now(),
    hash,
    clientDedupKey,
    payload,
  };
  await dbPut("fnol_drafts", record);
  return record;
}

export async function enqueuePhotoUpload(
  payload: PhotoUploadRecord["payload"],
  priority: QueueRecordPriority = "high"
): Promise<PhotoUploadRecord> {
  await migrateLegacyQueue();
  const hash = await computeQueueHash(payload);
  const id = `photo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const record: PhotoUploadRecord = {
    id,
    store: "photo_uploads",
    status: "queued",
    priority,
    retryCount: 0,
    maxRetries: 10,
    createdAt: Date.now(),
    hash,
    payload,
  };
  await dbPut("photo_uploads", record);
  return record;
}

export async function enqueueMutation(
  payload: MutationRecord["payload"],
  priority: QueueRecordPriority = "normal"
): Promise<MutationRecord> {
  await migrateLegacyQueue();
  const hash = await computeQueueHash(payload);
  const id = `mut_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const record: MutationRecord = {
    id,
    store: "mutations",
    status: "queued",
    priority,
    retryCount: 0,
    maxRetries: 10,
    createdAt: Date.now(),
    hash,
    payload,
  };
  await dbPut("mutations", record);
  return record;
}

export async function updateRecordStatus(
  storeName: string,
  id: string,
  status: QueueRecordStatus,
  errorMessage?: string
): Promise<void> {
  const all = await dbGetAll(storeName);
  const record = all.find((r) => r.id === id);
  if (!record) return;
  record.status = status;
  if (status === "uploading" || status === "syncing") {
    record.retryCount++;
    record.lastAttempt = Date.now();
  }
  if (errorMessage) record.errorMessage = errorMessage;
  await dbPut(storeName, record);
}

export async function removeRecord(storeName: string, id: string): Promise<void> {
  await dbDelete(storeName, id);
}

export async function getQueueStats(): Promise<QueueStats> {
  const all = await Promise.all(STORES.map((s) => dbGetAll(s)));
  const flat = all.flat();
  return {
    total: flat.length,
    queued: flat.filter((r) => r.status === "queued").length,
    uploading: flat.filter((r) => r.status === "uploading").length,
    syncing: flat.filter((r) => r.status === "syncing").length,
    synced: flat.filter((r) => r.status === "synced").length,
    failed: flat.filter((r) => r.status === "failed").length,
  };
}

export async function getPendingRecords(): Promise<QueueRecord[]> {
  const all = await Promise.all(STORES.map((s) => dbGetAll(s)));
  const flat = all.flat();
  return flat
    .filter((r) => r.status === "queued" || r.status === "failed")
    .sort((a, b) => {
      const order: Record<QueueRecordPriority, number> = {
        critical: 0,
        high: 1,
        normal: 2,
        low: 3,
      };
      const pDiff = order[a.priority] - order[b.priority];
      if (pDiff !== 0) return pDiff;
      return a.createdAt - b.createdAt;
    });
}

export async function getFailedRecords(): Promise<QueueRecord[]> {
  const all = await Promise.all(STORES.map((s) => dbGetAll(s)));
  return all.flat().filter((r) => r.status === "failed");
}

export async function getDraftById(id: string): Promise<FnolDraftRecord | undefined> {
  const drafts = await dbGetAll<FnolDraftRecord>("fnol_drafts");
  return drafts.find((d) => d.id === id);
}

export async function getAllDrafts(): Promise<FnolDraftRecord[]> {
  return dbGetAll<FnolDraftRecord>("fnol_drafts");
}

export async function clearSyncedOlderThan(hours: number): Promise<void> {
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  for (const storeName of STORES) {
    const all = await dbGetAll(storeName);
    for (const r of all) {
      if (r.status === "synced" && r.createdAt < cutoff) {
        await dbDelete(storeName, r.id);
      }
    }
  }
}

// ── Background Sync Trigger ──────────────────────────────────────────────────

export async function triggerBackgroundSync(tag = "insure-offline-sync"): Promise<void> {
  if ("serviceWorker" in navigator && "SyncManager" in window) {
    const reg = await navigator.serviceWorker.ready;
    await (reg as unknown as { sync: { register: (t: string) => Promise<void> } }).sync.register(tag);
  }
}

// ── Pure Reducer (for testing / deterministic state transitions) ─────────────

export interface QueueState {
  records: QueueRecord[];
}

export type QueueAction =
  | { type: "ENQUEUE"; record: QueueRecord }
  | { type: "ENQUEUE_OR_REPLACE"; record: QueueRecord }
  | { type: "UPDATE_STATUS"; id: string; status: QueueRecordStatus; errorMessage?: string }
  | { type: "REMOVE"; id: string }
  | { type: "SYNC_START"; ids: string[] }
  | { type: "SYNC_SUCCESS"; ids: string[] }
  | { type: "SYNC_FAILURE"; ids: string[]; errorMessage: string };

export function queueReducer(state: QueueState, action: QueueAction): QueueState {
  switch (action.type) {
    case "ENQUEUE":
      return { records: [...state.records, action.record] };

    case "ENQUEUE_OR_REPLACE": {
      const idx = state.records.findIndex(
        (r) => r.hash === action.record.hash && (r.status === "queued" || r.status === "failed")
      );
      if (idx >= 0) {
        const next = [...state.records];
        next[idx] = { ...action.record, id: next[idx].id };
        return { records: next };
      }
      return { records: [...state.records, action.record] };
    }

    case "UPDATE_STATUS": {
      const now = Date.now();
      return {
        records: state.records.map((r) =>
          r.id === action.id
            ? {
                ...r,
                status: action.status,
                lastAttempt: action.status === "syncing" || action.status === "uploading" ? now : r.lastAttempt,
                retryCount:
                  action.status === "syncing" || action.status === "uploading"
                    ? r.retryCount + 1
                    : r.retryCount,
                errorMessage: action.errorMessage ?? r.errorMessage,
              }
            : r
        ),
      };
    }

    case "REMOVE":
      return { records: state.records.filter((r) => r.id !== action.id) };

    case "SYNC_START": {
      const now = Date.now();
      return {
        records: state.records.map((r) =>
          action.ids.includes(r.id)
            ? { ...r, status: "syncing", lastAttempt: now, retryCount: r.retryCount + 1 }
            : r
        ),
      };
    }

    case "SYNC_SUCCESS":
      return {
        records: state.records.map((r) =>
          action.ids.includes(r.id) ? { ...r, status: "synced" } : r
        ),
      };

    case "SYNC_FAILURE":
      return {
        records: state.records.map((r) =>
          action.ids.includes(r.id)
            ? { ...r, status: "failed", errorMessage: action.errorMessage }
            : r
        ),
      };

    default:
      return state;
  }
}
