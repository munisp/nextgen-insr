// TypeScript enabled — Sprint 96 security audit
// W29: Migrated to Apache OpenDAL-backed storage abstraction.
// All operations route through server/lib/objectStorage.ts.
// The legacy forge-proxy path is REMOVED; everything goes through
// the unified operator configured via OPENDAL_SCHEME env var.

import {
  objectStoragePut,
  objectStoragePresignPut,
  objectStoragePresignGet,
  objectStorageUrl,
} from "./lib/objectStorage";

/**
 * Upload an object via the unified OpenDAL operator.
 * Replaces the legacy forge-proxy upload path.
 */
export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream"
): Promise<{ key: string; url: string }> {
  return objectStoragePut(relKey, data, contentType);
}

/**
 * Get a download URL for an object.
 * Returns a presigned GET URL when the backend supports it,
 * otherwise falls back to the canonical object URL.
 */
export async function storageGet(
  relKey: string
): Promise<{ key: string; url: string }> {
  const key = relKey.replace(/^\/+/, "");
  const { downloadUrl } = await objectStoragePresignGet(key);
  return { key, url: downloadUrl };
}

/**
 * P-wave perf (2026-09-19): presigned PUT for DIRECT client uploads.
 * Now routes through OpenDAL; backend swappable (S3, GCS, MinIO, fs, etc).
 * The caller (router) is responsible for auth, key scoping, and size/type
 * constraints BEFORE signing.
 */
export async function storagePresignPut(
  relKey: string,
  contentType: string,
  expiresInSeconds?: number
): Promise<{ key: string; uploadUrl: string; bucket: string; expiresIn: number }> {
  const key = relKey.replace(/^\/+/, "");
  const expiry = expiresInSeconds ?? 3600;
  const signed = await objectStoragePresignPut(key, contentType, expiry);
  return {
    key: signed.key,
    uploadUrl: signed.uploadUrl,
    bucket: signed.bucket,
    expiresIn: signed.expiresIn,
  };
}
