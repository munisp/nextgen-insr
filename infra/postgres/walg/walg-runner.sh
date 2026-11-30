#!/bin/bash
# 2026-11-30 (W4-A item 4, infra-audit PITR): wal-g sidecar runner.
# Two duties, forever:
#   1. WAL shipping: push every file the DB's archive_command drops into
#      /wal-archive (wal-g wal-push), then remove the local copy only
#      after a verified push (fail-closed: a failed push keeps the file
#      and retries — WAL gaps break PITR loudly, never silently).
#   2. Base backups: wal-g backup-push on BACKUP_INTERVAL_SECONDS, then
#      retention pruning (keep WALG_RETAIN_FULL backups + their WAL).
# Env: see walg.env.example (WALG_S3_PREFIX + S3 creds / MinIO endpoint).
set -uo pipefail

: "${WALG_S3_PREFIX:?WALG_S3_PREFIX must be set (e.g. s3://insureportal-pitr/postgres-0)}"
: "${PGPASSWORD:?PGPASSWORD must be set for backup-push}"
ARCHIVE_DIR="${ARCHIVE_DIR:-/wal-archive}"
PGDATA_DIR="${PGDATA_DIR:-/bitnami/postgresql/data}"
PGHOST="${PGHOST:-127.0.0.1}"
BACKUP_INTERVAL_SECONDS="${BACKUP_INTERVAL_SECONDS:-86400}"
WALG_RETAIN_FULL="${WALG_RETAIN_FULL:-7}"

echo "[wal-g] runner starting: archive=${ARCHIVE_DIR} backups every ${BACKUP_INTERVAL_SECONDS}s retain=${WALG_RETAIN_FULL}"
last_backup=0
while true; do
  # ── WAL shipping ──
  for wal in "${ARCHIVE_DIR}"/*; do
    [ -e "$wal" ] || continue
    case "$wal" in *.backup|*.tmp) continue;; esac
    if wal-g wal-push "$wal"; then
      rm -f "$wal"
    else
      echo "[wal-g] ERROR: wal-push failed for $wal — retained for retry (PITR gap if unresolved)" >&2
    fi
  done
  # ── Scheduled base backup + retention ──
  now=$(date +%s)
  if [ $((now - last_backup)) -ge "${BACKUP_INTERVAL_SECONDS}" ]; then
    if wal-g backup-push "${PGDATA_DIR}"; then
      last_backup=$now
      wal-g delete retain FULL "${WALG_RETAIN_FULL}" --confirm \
        && echo "[wal-g] retention: kept last ${WALG_RETAIN_FULL} full backups"
    else
      echo "[wal-g] ERROR: backup-push failed — will retry next cycle" >&2
    fi
  fi
  sleep 15
done
