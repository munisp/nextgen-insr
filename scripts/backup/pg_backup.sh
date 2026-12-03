#!/usr/bin/env bash
# ─── InsurePortal Database Backup Script ──────────────────────────────────────
# Automated daily backup with retention policy and verification.
# Schedule: cron — 0 2 * * * /opt/insureportal/scripts/backup/pg_backup.sh
#
# Required env vars:
#   DATABASE_URL        — PostgreSQL connection string
#   BACKUP_S3_BUCKET    — S3 bucket for backup storage (optional, stores locally if unset)
#   BACKUP_RETENTION_DAYS — Days to retain backups (default: 30)
#   BACKUP_ENCRYPTION_KEY — GPG key ID for encryption (optional)
#   SLACK_WEBHOOK_URL   — Slack webhook for notifications (optional)
#
# Catalog recording (B5): every run — success or failure — is recorded as a
# real row in the backup_jobs table (migration 0054) via psql against
# DATABASE_URL. Recording is best-effort by design: if the catalog insert
# itself fails (e.g. migration not yet applied) the backup still proceeds and
# a WARNING is logged; the run is simply absent from the catalog, which
# getBackupStatus then reports honestly as "no backups recorded".

set -euo pipefail

# ─── Configuration ────────────────────────────────────────────────────────────

BACKUP_DIR="${BACKUP_DIR:-/var/backups/insureportal}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_NAME="insureportal_${TIMESTAMP}"
LOG_FILE="${BACKUP_DIR}/backup_${TIMESTAMP}.log"

mkdir -p "${BACKUP_DIR}"

# ─── 2026-12-04 (W34, security P1 #19): WORM immutable backup tier ──────────
# Ransomware resilience: after the standard upload, the same archive is
# copied to a SECOND bucket/prefix that has S3 Object Lock enabled in
# COMPLIANCE mode (retention ${WORM_RETENTION_DAYS:-365} days). Objects there
# cannot be deleted or overwritten by ANY identity — including the backup
# role and the root account — until retention expires, so a compromised
# cluster cannot destroy the recovery path.
#
# One-time bucket setup (runbook):
#   aws s3api create-bucket --bucket "$WORM_S3_BUCKET" --object-lock-enabled-for-bucket ...
#   aws s3api put-object-lock-configuration --bucket "$WORM_S3_BUCKET" \
#     --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"COMPLIANCE","Days":365}}}'
#   aws s3api put-bucket-versioning --bucket "$WORM_S3_BUCKET" --versioning-configuration Status=Enabled
# WORM tier is ACTIVE only when WORM_S3_BUCKET is set; otherwise the step is
# skipped with a WARNING (honest absence, never silent).
WORM_S3_BUCKET="${WORM_S3_BUCKET:-}"
WORM_RETENTION_DAYS="${WORM_RETENTION_DAYS:-365}"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "${LOG_FILE}"
}

notify() {
    local message="$1"
    local color="${2:-good}"
    if [ -n "${SLACK_WEBHOOK_URL:-}" ]; then
        curl -s -X POST "${SLACK_WEBHOOK_URL}" \
            -H 'Content-Type: application/json' \
            -d "{\"attachments\":[{\"color\":\"${color}\",\"text\":\"${message}\"}]}" || true
    fi
}

# ─── B5: backup_jobs catalog recording ───────────────────────────────────────
# Best-effort real INSERT into backup_jobs (see header). Never aborts the
# backup itself when the catalog is unreachable.
BACKUP_STARTED_AT="$(date -u '+%Y-%m-%d %H:%M:%S+00')"
record_backup_job() {
    local status="$1"                # 'success' | 'failed'
    local size_bytes="${2:-NULL}"    # integer bytes, or NULL when unmeasured
    local location="${3:-}"          # dump path / s3 uri, '' → NULL
    local verification="${4:-unverified}"  # 'verified' | 'unverified' | 'failed'
    if [ -z "${DATABASE_URL:-}" ]; then
        return 0
    fi
    local location_sql="NULL"
    if [ -n "${location}" ]; then
        location_sql="'$(printf '%s' "${location}" | sed "s/'/''/g")'"
    fi
    psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -q -c \
        "INSERT INTO backup_jobs (started_at, finished_at, status, size_bytes, location, triggered_by, verification_status)
         VALUES ('${BACKUP_STARTED_AT}', NOW(), '${status}', ${size_bytes}, ${location_sql}, 'cron:pg_backup.sh', '${verification}')" \
        2>>"${LOG_FILE}" \
        || log "WARNING: backup_jobs catalog insert failed (migration 0054 applied?) — run continues uncatalogued"
}

# On any unhandled failure after this point, record the failed run before
# exiting (set -e aborts; this trap records first).
record_failure() {
    local rc=$?
    if [ "${rc}" -ne 0 ] && [ "${CATALOG_RECORDED:-0}" != "1" ]; then
        record_backup_job "failed"
    fi
}
trap record_failure EXIT

# ─── Pre-flight Checks ───────────────────────────────────────────────────────

if [ -z "${DATABASE_URL:-}" ]; then
    log "FATAL: DATABASE_URL is required"
    notify "🔴 Backup FAILED: DATABASE_URL not configured" "danger"
    exit 1
fi

if ! command -v pg_dump &>/dev/null; then
    log "FATAL: pg_dump not found"
    notify "🔴 Backup FAILED: pg_dump not installed" "danger"
    exit 1
fi

# Check disk space (require at least 10GB free)
AVAIL_KB=$(df "${BACKUP_DIR}" | tail -1 | awk '{print $4}')
if [ "${AVAIL_KB}" -lt 10485760 ]; then
    log "WARNING: Less than 10GB free disk space"
    notify "⚠️ Backup WARNING: Low disk space (${AVAIL_KB}KB available)" "warning"
fi

log "Starting backup: ${BACKUP_NAME}"

# ─── Full Database Dump ───────────────────────────────────────────────────────

log "Step 1/5: Running pg_dump (custom format, compressed)..."
pg_dump "${DATABASE_URL}" \
    --format=custom \
    --compress=9 \
    --verbose \
    --file="${BACKUP_DIR}/${BACKUP_NAME}.dump" \
    2>>"${LOG_FILE}"

DUMP_SIZE=$(du -sh "${BACKUP_DIR}/${BACKUP_NAME}.dump" | cut -f1)
log "Dump complete: ${DUMP_SIZE}"

# ─── Schema-Only Backup ──────────────────────────────────────────────────────

log "Step 2/5: Schema-only backup..."
pg_dump "${DATABASE_URL}" \
    --schema-only \
    --file="${BACKUP_DIR}/${BACKUP_NAME}_schema.sql" \
    2>>"${LOG_FILE}"

# ─── Verify Backup Integrity ─────────────────────────────────────────────────

log "Step 3/5: Verifying backup integrity..."
pg_restore --list "${BACKUP_DIR}/${BACKUP_NAME}.dump" > "${BACKUP_DIR}/${BACKUP_NAME}_toc.txt" 2>>"${LOG_FILE}"
TABLE_COUNT=$(grep -c "TABLE" "${BACKUP_DIR}/${BACKUP_NAME}_toc.txt" || echo "0")
log "Backup contains ${TABLE_COUNT} table definitions"

if [ "${TABLE_COUNT}" -lt 10 ]; then
    log "WARNING: Fewer than 10 tables in backup — may be incomplete"
    notify "⚠️ Backup WARNING: Only ${TABLE_COUNT} tables found" "warning"
fi

# Generate SHA256 checksum
sha256sum "${BACKUP_DIR}/${BACKUP_NAME}.dump" > "${BACKUP_DIR}/${BACKUP_NAME}.sha256"
log "Checksum: $(cat "${BACKUP_DIR}/${BACKUP_NAME}.sha256")"

# ─── Encrypt (OPS-4: mandatory in production — fail closed) ─────────────────
# Dumps contain full PII (BVN/NIN/DOB). Plaintext backups are a critical data
# protection violation; in production a missing encryption key is FATAL.
APP_ENV="${APP_ENV:-${NODE_ENV:-production}}"
if [ -n "${BACKUP_ENCRYPTION_KEY:-}" ]; then
    log "Step 3b: Encrypting backup..."
    gpg --batch --yes --recipient "${BACKUP_ENCRYPTION_KEY}" \
        --output "${BACKUP_DIR}/${BACKUP_NAME}.dump.gpg" \
        --encrypt "${BACKUP_DIR}/${BACKUP_NAME}.dump"
    rm "${BACKUP_DIR}/${BACKUP_NAME}.dump"
    log "Encrypted backup created"
elif [ "${APP_ENV}" = "production" ]; then
    rm -f "${BACKUP_DIR}/${BACKUP_NAME}.dump"   # do not leave plaintext behind
    log "ERROR: BACKUP_ENCRYPTION_KEY is required in production — refusing to store an unencrypted dump"
    echo "[pg_backup] FATAL: BACKUP_ENCRYPTION_KEY unset in production" >&2
    exit 1
else
    log "WARNING: BACKUP_ENCRYPTION_KEY unset — storing UNENCRYPTED dump (non-production only)"
fi

# ─── Upload to S3 (if configured) ────────────────────────────────────────────

if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
    log "Step 4/5: Uploading to S3..."
    UPLOAD_FILE="${BACKUP_DIR}/${BACKUP_NAME}.dump"
    [ -f "${BACKUP_DIR}/${BACKUP_NAME}.dump.gpg" ] && UPLOAD_FILE="${BACKUP_DIR}/${BACKUP_NAME}.dump.gpg"

    aws s3 cp "${UPLOAD_FILE}" "s3://${BACKUP_S3_BUCKET}/backups/${BACKUP_NAME}/" \
        --storage-class STANDARD_IA 2>>"${LOG_FILE}"
    aws s3 cp "${BACKUP_DIR}/${BACKUP_NAME}_schema.sql" "s3://${BACKUP_S3_BUCKET}/backups/${BACKUP_NAME}/" 2>>"${LOG_FILE}"
    aws s3 cp "${BACKUP_DIR}/${BACKUP_NAME}.sha256" "s3://${BACKUP_S3_BUCKET}/backups/${BACKUP_NAME}/" 2>>"${LOG_FILE}"
    log "Upload complete"

    # 2026-12-04 (W34, security P1 #19): WORM immutable copy (see header).
    if [ -n "${WORM_S3_BUCKET}" ]; then
        log "Step 4b/5: WORM tier upload (Object Lock COMPLIANCE, ${WORM_RETENTION_DAYS}d)"
        for f in "${UPLOAD_FILE}" "${BACKUP_DIR}/${BACKUP_NAME}_schema.sql" "${BACKUP_DIR}/${BACKUP_NAME}.sha256"; do
            aws s3 cp "$f" "s3://${WORM_S3_BUCKET}/worm/${BACKUP_NAME}/" \
                --object-lock-mode COMPLIANCE \
                --object-lock-retain-until-date "$(date -u -d "+${WORM_RETENTION_DAYS} days" +%Y-%m-%dT%H:%M:%SZ)" \
                2>>"${LOG_FILE}"
        done
        log "WORM tier upload complete — immutable until retention expiry"
    else
        log "Step 4b/5: WORM tier skipped (WORM_S3_BUCKET not set) — backups remain MUTABLE; ransomware exposure stands"
    fi
else
    log "Step 4/5: Skipped (BACKUP_S3_BUCKET not set — local only)"
fi

# ─── Retention Cleanup ────────────────────────────────────────────────────────

log "Step 5/5: Cleaning backups older than ${RETENTION_DAYS} days..."
DELETED=$(find "${BACKUP_DIR}" -name "insureportal_*.dump*" -mtime +${RETENTION_DAYS} -delete -print | wc -l)
find "${BACKUP_DIR}" -name "insureportal_*_schema.sql" -mtime +${RETENTION_DAYS} -delete
find "${BACKUP_DIR}" -name "insureportal_*.sha256" -mtime +${RETENTION_DAYS} -delete
find "${BACKUP_DIR}" -name "insureportal_*_toc.txt" -mtime +${RETENTION_DAYS} -delete
find "${BACKUP_DIR}" -name "backup_*.log" -mtime +${RETENTION_DAYS} -delete
log "Deleted ${DELETED} old backup files"

# ─── Summary ─────────────────────────────────────────────────────────────────

log "Backup complete: ${BACKUP_NAME}"
log "  Size: ${DUMP_SIZE}"
log "  Tables: ${TABLE_COUNT}"
log "  Retention: ${RETENTION_DAYS} days"

# ─── B5: record the successful run in the backup_jobs catalog ────────────────
FINAL_DUMP="${BACKUP_DIR}/${BACKUP_NAME}.dump"
[ -f "${FINAL_DUMP}.gpg" ] && FINAL_DUMP="${FINAL_DUMP}.gpg"
DUMP_SIZE_BYTES="NULL"
[ -f "${FINAL_DUMP}" ] && DUMP_SIZE_BYTES=$(stat -c%s "${FINAL_DUMP}")
BACKUP_LOCATION="${FINAL_DUMP}"
if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
    BACKUP_LOCATION="s3://${BACKUP_S3_BUCKET}/backups/${BACKUP_NAME}/"
fi
# The TOC listing above is a real integrity check: >=10 tables ⇒ verified.
VERIFICATION="failed"
[ "${TABLE_COUNT}" -ge 10 ] && VERIFICATION="verified"
record_backup_job "success" "${DUMP_SIZE_BYTES}" "${BACKUP_LOCATION}" "${VERIFICATION}"
CATALOG_RECORDED=1

notify "✅ InsurePortal backup successful: ${BACKUP_NAME} (${DUMP_SIZE}, ${TABLE_COUNT} tables)" "good"
