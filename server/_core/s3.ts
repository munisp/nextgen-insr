/**
 * Generic object-storage upload helper (W29 — migrated to OpenDAL).
 * Used by j20-scheduler for report artifacts and by storage.ts presign flow.
 * Backend is swappable via OPENDAL_SCHEME env var (s3|fs|memory).
 */

import {
  objectStoragePut,
  objectStoragePresignPut,
  objectStorageUrl,
  getObjectStorageOperator,
  OBJECT_STORAGE_BUCKETS,
} from "../lib/objectStorage";

// Legacy env var aliases (kept for backward compatibility; OpenDAL reads
// its own OPENDAL_* vars but we fall back to the existing MINIO_* set).
const REPORTS_BUCKET = process.env.REPORTS_BUCKET ?? OBJECT_STORAGE_BUCKETS.REPORTS;
const UPLOADS_BUCKET = process.env.MINIO_UPLOADS_BUCKET ?? OBJECT_STORAGE_BUCKETS.UPLOADS;

/**
 * Upload an object and return its URL.
 * Delegates to the OpenDAL-backed objectStoragePut.
 */
export async function uploadToS3(
  key: string,
  body: Buffer | Uint8Array | string,
  contentType: string
): Promise<string> {
  const result = await objectStoragePut(key, body, contentType);
  return result.url;
}

// ── Presigned PUT for direct client uploads (P-wave perf, 2026-09-19) ────────
// Kept for backward compatibility; now routes through OpenDAL.

/**
 * Issue a presigned PUT URL for a direct-to-object-storage client upload.
 * `contentType` is baked into the signature (a PUT with a different
 * Content-Type is rejected). expiresInSeconds defaults to 1 hour.
 */
export async function getPresignedPutUrl(
  key: string,
  contentType: string,
  expiresInSeconds = 3600
): Promise<{ uploadUrl: string; bucket: string; key: string; expiresIn: number }> {
  const signed = await objectStoragePresignPut(key, contentType, expiresInSeconds);
  return { uploadUrl: signed.uploadUrl, bucket: signed.bucket, key: signed.key, expiresIn: signed.expiresIn };
}

// Re-export operator for consumers that need raw OpenDAL access
export { getObjectStorageOperator, OBJECT_STORAGE_BUCKETS };
