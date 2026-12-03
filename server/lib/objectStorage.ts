/**
 * server/lib/objectStorage.ts — W29 Apache OpenDAL storage abstraction layer
 *
 * Replaces direct S3/MinIO coupling with a unified operator-style interface.
 * Backend is swappable via OPENDAL_SCHEME env var (s3, fs, memory).
 * Fail-closed: missing config in production = throw at boot.
 *
 * API surface: put, get, delete, stat, list, presignRead, presignWrite
 * All paths are relative keys (no leading slash enforcement — normalized).
 */

import { Operator, type PresignedRequest } from "opendal";

// ── Configuration helpers ────────────────────────────────────────────────────

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optEnv(name: string, defaultValue?: string): string | undefined {
  return process.env[name] ?? defaultValue;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

// ── Deprecation-aware env lookup (OPENDAL_* first, legacy fallback) ─────────

/**
 * Resolve a storage config value from env with the OPENDAL_* name first,
 * then legacy fallback, then default. In production, missing values throw.
 *
 * @param opendalName   Primary env var (OPENDAL_S3_*)
 * @param legacyName    Legacy env var (MINIO_*, S3_*)
 * @param devDefault    Default value for non-production environments
 */
function resolveStorageConfig(
  opendalName: string,
  legacyName: string,
  devDefault: string
): string {
  const opendalValue = process.env[opendalName];
  if (opendalValue && opendalValue.trim() !== "") {
    return opendalValue;
  }
  const legacyValue = process.env[legacyName];
  if (legacyValue && legacyValue.trim() !== "") {
    // W29 deprecation: log once so operators know to migrate
    // Use a module-level flag to avoid spamming
    _logDeprecationOnce(legacyName, opendalName);
    return legacyValue;
  }
  if (isProduction()) {
    throw new Error(
      `Missing required environment variable: ${opendalName} (legacy ${legacyName} also unset)`
    );
  }
  return devDefault;
}

const _deprecatedLogged = new Set<string>();
function _logDeprecationOnce(legacyName: string, opendalName: string): void {
  if (_deprecatedLogged.has(legacyName)) return;
  _deprecatedLogged.add(legacyName);
  // eslint-disable-next-line no-console
  console.warn(
    `[W29 DEPRECATION] Environment variable ${legacyName} is deprecated. ` +
      `Please migrate to ${opendalName}.`
  );
}

// ── Operator builder (fail-closed in production) ─────────────────────────────

/**
 * Build the OpenDAL operator from environment variables.
 * Fail-closed in production: every required field must be present.
 */
function buildOperator(): Operator {
  const scheme = optEnv("OPENDAL_SCHEME", "s3");

  if (scheme === "memory") {
    if (isProduction()) {
      throw new Error(
        "OPENDAL_SCHEME=memory is forbidden in production (data is ephemeral)"
      );
    }
    return new Operator("memory", {});
  }

  if (scheme === "fs") {
    if (isProduction()) {
      const allowFs = optEnv("OPENDAL_ALLOW_FS_IN_PROD", "false") === "true";
      if (!allowFs) {
        throw new Error(
          "OPENDAL_SCHEME=fs is forbidden in production. " +
            "Set OPENDAL_ALLOW_FS_IN_PROD=true only for break-glass scenarios."
        );
      }
      // eslint-disable-next-line no-console
      console.error(
        "[W29 BREAK-GLASS] OPENDAL_SCHEME=fs allowed in production via OPENDAL_ALLOW_FS_IN_PROD=true"
      );
    }
    const root = optEnv("OPENDAL_FS_ROOT", "/tmp/opendal-fs") ?? "/tmp/opendal-fs";
    return new Operator("fs", { root });
  }

  if (scheme === "s3") {
    const prod = isProduction();
    const bucket = prod
      ? requireEnv("OPENDAL_S3_BUCKET")
      : resolveStorageConfig(
          "OPENDAL_S3_BUCKET",
          "MINIO_UPLOADS_BUCKET",
          "insureportal-uploads"
        );
    const region = prod
      ? requireEnv("OPENDAL_S3_REGION")
      : resolveStorageConfig("OPENDAL_S3_REGION", "S3_REGION", "us-east-1");
    const endpoint = prod
      ? requireEnv("OPENDAL_S3_ENDPOINT")
      : resolveStorageConfig(
          "OPENDAL_S3_ENDPOINT",
          "MINIO_ENDPOINT",
          "http://minio:9000"
        );
    const accessKeyId = prod
      ? requireEnv("OPENDAL_S3_ACCESS_KEY_ID")
      : resolveStorageConfig(
          "OPENDAL_S3_ACCESS_KEY_ID",
          "MINIO_ACCESS_KEY",
          "minioadmin"
        );
    const secretAccessKey = prod
      ? requireEnv("OPENDAL_S3_SECRET_ACCESS_KEY")
      : resolveStorageConfig(
          "OPENDAL_S3_SECRET_ACCESS_KEY",
          "MINIO_SECRET_KEY",
          "minioadmin"
        );

    // Optional WORM / versioning passthrough for ransomware resilience (W29)
    const enableVersioning =
      optEnv("OPENDAL_S3_ENABLE_VERSIONING", "false") === "true";
    const objectLockMode = optEnv("OPENDAL_S3_OBJECT_LOCK_MODE", ""); // GOVERNANCE | COMPLIANCE
    const objectLockRetainDays = parseInt(
      optEnv("OPENDAL_S3_OBJECT_LOCK_RETAIN_DAYS", "0") ?? "0",
      10
    );

    // OpenDAL Rust operator options are Record<string, string> — stringify all values
    const options: Record<string, string> = {
      bucket,
      region,
      endpoint,
      access_key_id: accessKeyId,
      secret_access_key: secretAccessKey,
      // Force path-style for MinIO compatibility (same as prior S3Client config)
      enable_virtual_host_style: "false",
    };

    if (enableVersioning) {
      options.enable_versioning = "true";
    }
    if (objectLockMode) {
      options.object_lock_mode = objectLockMode;
      if (objectLockRetainDays > 0) {
        options.object_lock_retain_until_date = String(objectLockRetainDays);
      }
    }

    return new Operator("s3", options);
  }

  throw new Error(`Unsupported OPENDAL_SCHEME: ${scheme}`);
}

// ── Singleton operator (lazy init, but fails loud on first use) ──────────────

let _operator: Operator | null = null;

export function getObjectStorageOperator(): Operator {
  if (!_operator) {
    _operator = buildOperator();
  }
  return _operator;
}

/** Expose for tests that need to swap the operator. */
export function setObjectStorageOperator(op: Operator): void {
  _operator = op;
}

/** Reset operator (useful for test isolation). */
export function resetObjectStorageOperator(): void {
  _operator = null;
}

// ── Normalisation helpers ────────────────────────────────────────────────────

function normalizeKey(key: string): string {
  return key.replace(/^\/+/, "");
}

/** OpenDAL fs backend returns contentLength as bigint; normalize to number. */
function toNumber(val: bigint | number | undefined | null): number {
  if (val == null) return 0;
  if (typeof val === "bigint") return Number(val);
  return val;
}

/** OpenDAL fs backend returns lastModified as ISO string; normalize to Date. */
function toDate(val: string | Date | undefined | null): Date | undefined {
  if (val == null) return undefined;
  if (val instanceof Date) return val;
  const d = new Date(val);
  return isNaN(d.getTime()) ? undefined : d;
}

/** Extract path from an OpenDAL list entry (path may be a function or property). */
function entryPath(entry: { path?: string | (() => string) }): string {
  if (typeof entry.path === "function") {
    return entry.path();
  }
  return entry.path ?? "";
}

// ── High-level typed API ─────────────────────────────────────────────────────

export interface StoragePutResult {
  key: string;
  url: string; // Public / internal URL of the object
}

export interface StorageGetResult {
  key: string;
  data: Buffer;
  contentType?: string;
  contentLength: number;
  lastModified?: Date;
}

export interface StorageStatResult {
  key: string;
  contentLength: number;
  contentType?: string;
  lastModified?: Date;
  etag?: string;
}

export interface StorageListEntry {
  key: string;
  contentLength: number;
  lastModified?: Date;
}

export interface StoragePresignResult {
  uploadUrl: string;
  method: string;
  headers: Record<string, string>;
  key: string;
  bucket: string;
  expiresIn: number;
}

/**
 * Write an object. Returns the internal/public URL.
 * For S3/MinIO path-style: {endpoint}/{bucket}/{key}
 */
export async function objectStoragePut(
  key: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream"
): Promise<StoragePutResult> {
  const op = getObjectStorageOperator();
  const nKey = normalizeKey(key);
  const body = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
  await op.write(nKey, body);
  // Build canonical URL from operator config (S3 path-style contract)
  const url = buildObjectUrl(nKey);
  return { key: nKey, url };
}

/**
 * Read an object into memory.
 */
export async function objectStorageGet(key: string): Promise<StorageGetResult> {
  const op = getObjectStorageOperator();
  const nKey = normalizeKey(key);
  const data = await op.read(nKey);
  const meta = await op.stat(nKey);
  return {
    key: nKey,
    data: Buffer.from(data),
    contentType: meta.contentType ?? undefined,
    contentLength: toNumber(meta.contentLength),
    lastModified: toDate(meta.lastModified),
  };
}

/**
 * Delete an object. Idempotent: no error if object does not exist.
 */
export async function objectStorageDelete(key: string): Promise<void> {
  const op = getObjectStorageOperator();
  const nKey = normalizeKey(key);
  try {
    await op.delete(nKey);
  } catch {
    // OpenDAL delete is idempotent for most backends; swallow silently.
  }
}

/**
 * Stat an object. Throws if not found.
 */
export async function objectStorageStat(key: string): Promise<StorageStatResult> {
  const op = getObjectStorageOperator();
  const nKey = normalizeKey(key);
  const meta = await op.stat(nKey);
  return {
    key: nKey,
    contentLength: toNumber(meta.contentLength),
    contentType: meta.contentType ?? undefined,
    lastModified: toDate(meta.lastModified),
    etag: meta.etag ?? undefined,
  };
}

/**
 * List objects under a prefix.
 * Note: fs backend list entries have no metadata; we stat each entry to
 * get size. Directory entries (paths ending with "/") are skipped.
 */
export async function objectStorageList(
  prefix: string,
  limit = 1000
): Promise<StorageListEntry[]> {
  const op = getObjectStorageOperator();
  const nPrefix = normalizeKey(prefix);
  const entries: StorageListEntry[] = [];
  // opendal Node list() resolves to Entry[] (sync-iterable) — plain for..of
  const lister = await op.list(nPrefix);
  for (const entry of lister) {
    if (entries.length >= limit) break;
    const p = entryPath(entry);
    // Skip directory entries (fs backend includes the prefix itself)
    if (p.endsWith("/")) continue;
    // For fs backend, metadata is absent from list entries; stat individually
    let contentLength = 0;
    let lastModified: Date | undefined;
    const meta = (entry as any).metadata;
    if (meta && typeof meta.contentLength !== "undefined") {
      contentLength = toNumber(meta.contentLength);
      lastModified = toDate(meta.lastModified);
    } else {
      try {
        const statMeta = await op.stat(p);
        contentLength = toNumber(statMeta.contentLength);
        lastModified = toDate(statMeta.lastModified);
      } catch {
        // stat failed — skip silently
        continue;
      }
    }
    entries.push({ key: p, contentLength, lastModified });
  }
  return entries;
}

// ── Presigned URLs ───────────────────────────────────────────────────────────

/**
 * Issue a presigned PUT URL for direct client upload.
 * Throws if the backend does not support presign (e.g. fs, memory).
 * Fail-closed: no silent fake-URL fallback.
 */
export async function objectStoragePresignPut(
  key: string,
  contentType: string,
  expiresInSeconds = 3600
): Promise<StoragePresignResult> {
  const op = getObjectStorageOperator();
  const nKey = normalizeKey(key);

  const presigned: PresignedRequest = await op.presignWrite(
    nKey,
    expiresInSeconds
  );
  return {
    uploadUrl: presigned.url,
    method: presigned.method,
    headers: presigned.headers ?? {},
    key: nKey,
    bucket: resolveStorageConfig(
      "OPENDAL_S3_BUCKET",
      "MINIO_UPLOADS_BUCKET",
      "insureportal-uploads"
    ),
    expiresIn: expiresInSeconds,
  };
}

/**
 * Issue a presigned GET URL for direct client download.
 * Throws if the backend does not support presign.
 */
export async function objectStoragePresignGet(
  key: string,
  expiresInSeconds = 3600
): Promise<{ downloadUrl: string; expiresIn: number }> {
  const op = getObjectStorageOperator();
  const nKey = normalizeKey(key);
  const presigned: PresignedRequest = await op.presignRead(
    nKey,
    expiresInSeconds
  );
  return { downloadUrl: presigned.url, expiresIn: expiresInSeconds };
}

// ── URL builder ──────────────────────────────────────────────────────────────

/**
 * Build the canonical object URL from env config.
 * For S3 path-style:  {endpoint}/{bucket}/{key}
 * For fs:             file://{root}/{key}
 * For memory:         memory://{key}
 *
 * In production this exercises the same requireEnv checks as buildOperator()
 * via getObjectStorageOperator(), ensuring fail-closed behavior.
 */
function buildObjectUrl(key: string): string {
  // Ensure the operator is initialized (and therefore fail-closed checks run)
  getObjectStorageOperator();

  const scheme = optEnv("OPENDAL_SCHEME", "s3");
  if (scheme === "fs") {
    const root = optEnv("OPENDAL_FS_ROOT", "/tmp/opendal-fs");
    return `file://${root}/${key}`;
  }
  if (scheme === "memory") {
    return `memory://${key}`;
  }
  // s3 (or other object backends)
  const endpoint = resolveStorageConfig(
    "OPENDAL_S3_ENDPOINT",
    "MINIO_ENDPOINT",
    "http://minio:9000"
  );
  const bucket = resolveStorageConfig(
    "OPENDAL_S3_BUCKET",
    "MINIO_UPLOADS_BUCKET",
    "insureportal-uploads"
  );
  const cleanEndpoint = endpoint.replace(/\/+$/, "");
  return `${cleanEndpoint}/${bucket}/${key}`;
}

/**
 * Public helper to resolve an object key to its canonical URL
 * without reading/writing.
 */
export function objectStorageUrl(key: string): string {
  return buildObjectUrl(normalizeKey(key));
}

// ── Bucket constants (re-exported for lakehouse consumers) ───────────────────

export const OBJECT_STORAGE_BUCKETS = {
  TRANSACTIONS: "insureportal-transactions",
  SETTLEMENTS: "insureportal-settlements",
  FRAUD_EVENTS: "insureportal-fraud-events",
  AGENT_METRICS: "insureportal-agent-metrics",
  REPORTS: "insureportal-reports",
  UPLOADS: "insureportal-uploads",
} as const;
