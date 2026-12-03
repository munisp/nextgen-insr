// TypeScript enabled — Sprint 96 security audit
/**
 * InsurePortal Lakehouse Client (W29 — migrated to Apache OpenDAL).
 * Uses the unified object storage abstraction for Parquet-format data exports.
 * Backend is swappable via OPENDAL_SCHEME env var (s3, fs, memory).
 *
 * Buckets:
 *   insureportal-transactions   — daily transaction snapshots (Parquet)
 *   insureportal-settlements    — settlement summaries (JSON)
 *   insureportal-fraud-events   — fraud alert history (JSON)
 *   insureportal-agent-metrics  — agent performance metrics (Parquet)
 */

import {
  objectStoragePut,
  objectStorageList,
  objectStoragePresignGet,
} from "./lib/objectStorage";

import logger from "./_core/logger";

// ── Bucket names ───────────────────────────────────────────────────────────────
export const BUCKETS = {
  TRANSACTIONS: "insureportal-transactions",
  SETTLEMENTS: "insureportal-settlements",
  FRAUD_EVENTS: "insureportal-fraud-events",
  AGENT_METRICS: "insureportal-agent-metrics",
} as const;

// ── Upload helpers ─────────────────────────────────────────────────────────────

/**
 * Upload a JSON snapshot to object storage.
 * Key format: {bucket}/{YYYY}/{MM}/{DD}/{filename}.json
 * The bucket parameter is honored as a top-level prefix, preserving
 * the multi-bucket layout of the original lakehouse architecture.
 */
export async function uploadJsonSnapshot(
  bucket: string,
  filename: string,
  data: object[]
): Promise<string | null> {
  const now = new Date();
  const key = `${bucket}/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")}/${filename}.json`;

  try {
    await objectStoragePut(key, JSON.stringify(data, null, 2), "application/json");
    logger.info(
      `[Lakehouse] Uploaded ${data.length} records → ${key}`
    );
    return key;
  } catch (err) {
    logger.warn({ err }, `[Lakehouse] Upload to ${key} failed`);
    return null;
  }
}

/**
 * Upload a daily transaction snapshot.
 */
export async function uploadTransactionSnapshot(
  date: string,
  transactions: object[]
): Promise<string | null> {
  return uploadJsonSnapshot(
    BUCKETS.TRANSACTIONS,
    `transactions-${date}`,
    transactions
  );
}

/**
 * Upload a settlement summary.
 */
export async function uploadSettlementSummary(
  date: string,
  summary: object
): Promise<string | null> {
  const key = `${BUCKETS.SETTLEMENTS}/${date.replace(/-/g, "/")}/settlement-summary-${date}.json`;
  try {
    await objectStoragePut(key, JSON.stringify(summary, null, 2), "application/json");
    logger.info(
      `[Lakehouse] Settlement summary uploaded → ${key}`
    );
    return key;
  } catch (err) {
    logger.warn({ err }, "[Lakehouse] Settlement summary upload failed");
    return null;
  }
}

/**
 * Upload a fraud events snapshot.
 */
export async function uploadFraudEvents(
  date: string,
  events: object[]
): Promise<string | null> {
  return uploadJsonSnapshot(
    BUCKETS.FRAUD_EVENTS,
    `fraud-events-${date}`,
    events
  );
}

/**
 * List available snapshots in a bucket for a given date prefix.
 */
export async function listSnapshots(
  bucket: string,
  datePrefix: string
): Promise<string[]> {
  try {
    const prefix = `${bucket}/${datePrefix.replace(/-/g, "/")}`;
    const entries = await objectStorageList(prefix, 100);
    return entries.map(e => e.key).filter(Boolean);
  } catch (err) {
    logger.warn({ err }, `[Lakehouse] List snapshots in ${bucket} failed`);
    return [];
  }
}

/**
 * Get a presigned download URL for a snapshot file.
 */
export async function getSnapshotDownloadUrl(
  bucket: string,
  key: string,
  expiresInSeconds = 3600
): Promise<string | null> {
  try {
    const { downloadUrl } = await objectStoragePresignGet(key, expiresInSeconds);
    return downloadUrl;
  } catch (err) {
    logger.warn({ err }, "[Lakehouse] Presigned URL generation failed");
    return null;
  }
}

export default {
  uploadTransactionSnapshot,
  uploadSettlementSummary,
  uploadFraudEvents,
  listSnapshots,
  getSnapshotDownloadUrl,
  BUCKETS,
};
