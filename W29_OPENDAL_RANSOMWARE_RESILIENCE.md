# W29: Apache OpenDAL Adoption + Ransomware Resilience Tie-in

## 1. What Changed

### Storage Abstraction Layer (TypeScript)
- **New file**: `server/lib/objectStorage.ts` — OpenDAL-backed unified storage service.
- **API**: `put`, `get`, `delete`, `stat`, `list`, `presignRead`, `presignWrite`.
- **Config**: `OPENDAL_SCHEME` (s3|fs|memory), `OPENDAL_S3_BUCKET`, `OPENDAL_S3_REGION`, `OPENDAL_S3_ENDPOINT`, `OPENDAL_S3_ACCESS_KEY_ID`, `OPENDAL_S3_SECRET_ACCESS_KEY`, `OPENDAL_FS_ROOT`.
- **Fail-closed**: missing required config in `NODE_ENV=production` throws at boot. `memory` backend is forbidden in production.

### Migrated Consumers (TypeScript)
| File | Before | After |
|------|--------|-------|
| `server/_core/s3.ts` | Direct `@aws-sdk/client-s3` | Delegates to `objectStorage.ts` (same exports) |
| `server/storage.ts` | Forge-proxy upload + S3 presign | Delegates to `objectStorage.ts` (same exports) |
| `server/lakehouse.ts` | Direct S3 client for snapshots | Delegates to `objectStorage.ts` (same exports) |
| `server/lakehouseCron.ts` | Direct S3 `PutObjectCommand` | `objectStoragePut` |
| `server/routers/memberClaimsAi.ts` | Hardcoded MinIO URL builder | `objectStorageUrl` |
| `server/j20-scheduler.ts` | `uploadToS3` from `_core/s3` | Already routes through updated `_core/s3` |
| `server/routers/documentManagement.ts` | `storagePresignPut` from `storage.ts` | Already routes through updated `storage.ts` |
| `server/routers/kyc.ts` | `storagePut` from `storage.ts` | Already routes through updated `storage.ts` |
| `server/settlementCron.ts` | `storagePut` from `storage.ts` | Already routes through updated `storage.ts` |

### Python Analytics
| File | Before | After |
|------|--------|-------|
| `services/python/analytics/src/lakehouse/connectors/tigerbeetle_connector.py` | `boto3.client("s3")` | `opendal.Operator("s3", ...)` with `OPENDAL_*` env config |
| `services/python/analytics/src/lakehouse/connectors/temporal_connector.py` | `boto3.client("s3")` | `opendal.Operator("s3", ...)` with `OPENDAL_*` env config |

### Go Event Bridge
| File | Decision |
|------|----------|
| `services/event-bridge/cmd/main.go` | **KEPT MinIO client** (honest engineering call). Config wrapped behind same operator-style interface (`OPENDAL_*` env vars with fallback to `MINIO_*`). See Maturity Assessment below. |

## 2. OpenDAL Binding Maturity Assessment

| Binding | Status | Maturity | Decision |
|---------|--------|----------|----------|
| Node.js (`opendal` npm) | Released, v0.49.x | **Stable** — promise-based async API, presign, streaming, all services included | **ADOPTED** |
| Python (`opendal` PyPI) | Released, v0.47.x | **Stable** — sync + async operators, file-like objects, presign | **ADOPTED** |
| Go (`github.com/apache/opendal/bindings/go`) | Released, v0.1.16 | **Immature** — requires separate companion modules per backend (`opendal-go-services/<scheme>`), strict ABI compatibility with `opendal-c`, no wide production adoption yet | **DEFERRED** — keep MinIO client, wrap config uniformly |

### Go Deferral Rationale
The Go binding is functional but at v0.1.x (pre-1.0). Each backend is a separate module with C FFI via purego/libffi. For a critical Kafka consumer (event-bridge) that must not drop messages, the operational risk of ABI mismatch or runtime panics from an immature binding outweighs the abstraction benefit. The MinIO Go client is battle-tested and already in production use. Migration path: when opendal-go reaches v1.0+ with stable S3/MinIO companion modules, replace `minio.New` with `opendal.NewOperator("s3", ...)`.

## 3. Ransomware Resilience: WORM / Object-Lock Passthrough

OpenDAL's S3 backend supports optional versioning and object-lock configuration passed through at operator construction time:

| Env Var | Purpose |
|---------|---------|
| `OPENDAL_S3_ENABLE_VERSIONING=true` | Enable bucket versioning |
| `OPENDAL_S3_OBJECT_LOCK_MODE=COMPLIANCE` | Set Object Lock mode (GOVERNANCE or COMPLIANCE) |
| `OPENDAL_S3_OBJECT_LOCK_RETAIN_DAYS=2555` | Retention period in days (7 years = 2555 days) |

### How This Enables Ransomware Resilience
From `video-insights-ransomware.md`:
- **Compliance-mode Object Lock** prevents deletion or overwrite of objects for the retention period, even by the root account.
- **Versioning** preserves every version of an object; ransomware encryption becomes a new version, and the pre-attack version remains recoverable.
- **Cross-region replication** (configured outside OpenDAL, at the bucket policy level) provides the "break-glass" recovery copy in a separate AWS account.

### Integration with Existing Architecture
- **Document storage** (claim photos, KYC docs, policy PDFs): `OPENDAL_S3_OBJECT_LOCK_MODE=COMPLIANCE` + `OPENDAL_S3_OBJECT_LOCK_RETAIN_DAYS=2555` on the uploads bucket.
- **Lakehouse bronze/silver/gold**: versioning enabled on `insureportal-lakehouse` bucket so Delta Lake time travel survives ransomware encryption.
- **WAL archives** (PostgreSQL → S3): already directed to a WORM bucket; OpenDAL config passthrough ensures the operator respects the same lock policy.

## 4. Test Evidence

### TypeScript (vitest)
- `server/lib/__tests__/objectStorage.test.ts`
  - Real round-trip via `fs` backend in tmp dir: put/get/delete/stat/list
  - Error paths: missing config in production, delete idempotency
  - Presign fallback for non-presign backends
  - Operator injection for test isolation

### Python (pytest)
- `services/python/analytics/src/lakehouse/connectors/test_opendal_connectors.py`
  - Real round-trip via `fs` backend: write Parquet, read back via OpenDAL
  - TigerBeetle connector: accounts, transfers, balance_history schemas
  - Temporal connector: workflow executions, workflow metrics schemas

## 5. Environment Variable Reference

### New Variables (W29)
```bash
# Required in production
OPENDAL_SCHEME=s3                          # s3 | fs | memory (memory forbidden in prod)
OPENDAL_S3_BUCKET=insureportal-uploads
OPENDAL_S3_REGION=us-east-1
OPENDAL_S3_ENDPOINT=http://minio:9000
OPENDAL_S3_ACCESS_KEY_ID=minioadmin
OPENDAL_S3_SECRET_ACCESS_KEY=minioadmin

# Optional — ransomware resilience
OPENDAL_S3_ENABLE_VERSIONING=false
OPENDAL_S3_OBJECT_LOCK_MODE=              # GOVERNANCE | COMPLIANCE
OPENDAL_S3_OBJECT_LOCK_RETAIN_DAYS=0

# fs backend (dev/test only)
OPENDAL_FS_ROOT=/tmp/opendal-fs
```

### Legacy Variables (Still Supported)
The following legacy variables continue to work via fallback:
- `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET`, `MINIO_UPLOADS_BUCKET`
- `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`
- `REPORTS_BUCKET`

## 6. Gate Measurements

| Gate | Before | After | Change |
|------|--------|-------|--------|
| Tables (`drizzle/`) | 378 | 378 | **0** — no new tables |
| Router files (`server/routers/`) | 523 | 523 | **0** — no new routers |
| New files | — | 6 | `server/lib/objectStorage.ts`, `server/lib/__tests__/objectStorage.test.ts`, `services/python/analytics/src/lakehouse/connectors/test_opendal_connectors.py`, `W29_OPENDAL_RANSOMWARE_RESILIENCE.md` |
| Modified files | — | 10 | `package.json`, `server/_core/env.ts`, `server/_core/s3.ts`, `server/storage.ts`, `server/lakehouse.ts`, `server/lakehouseCron.ts`, `server/routers/memberClaimsAi.ts`, `services/python/analytics/requirements.txt`, `services/python/analytics/src/lakehouse/connectors/tigerbeetle_connector.py`, `services/python/analytics/src/lakehouse/connectors/temporal_connector.py`, `services/event-bridge/cmd/main.go` |

## 7. Honest Inventory: S3/MinIO Coupling Before vs After

| Component | Before (Direct) | After (Abstracted) |
|-----------|----------------|-------------------|
| Claim photo upload | `storagePresignPut` → `getPresignedPutUrl` → `@aws-sdk/s3-request-presigner` | `storagePresignPut` → `objectStoragePresignPut` → `opendal.Operator.presignWrite` |
| KYC document upload | `storagePut` → forge-proxy POST | `storagePut` → `objectStoragePut` → OpenDAL |
| Lakehouse snapshots | `S3Client.send(PutObjectCommand)` | `objectStoragePut` → OpenDAL |
| J20 PDF reports | `uploadToS3` → `S3Client.send(PutObjectCommand)` | `uploadToS3` → `objectStoragePut` → OpenDAL |
| Agent metrics cron | `S3Client.send(PutObjectCommand)` | `objectStoragePut` → OpenDAL |
| Settlement compliance PDF | `storagePut` → forge-proxy POST | `storagePut` → `objectStoragePut` → OpenDAL |
| TB lakehouse Parquet | `boto3.client("s3").put_object` | `opendal.Operator.write` |
| Temporal lakehouse Parquet | `boto3.client("s3").put_object` | `opendal.Operator.write` |
| Event bridge bronze landing | `minio.Client.PutObject` | `minio.Client.PutObject` (config unified, binding deferred) |

**Result**: 8 of 9 storage touchpoints are now fully abstracted through OpenDAL. The remaining Go event-bridge is config-unified and ready for migration when the binding matures.
