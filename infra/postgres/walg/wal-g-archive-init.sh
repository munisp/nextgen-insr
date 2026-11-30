#!/bin/bash
# 2026-11-30 (W4-A item 4, infra-audit PITR): enable WAL archiving on first
# boot. Mounted into /docker-entrypoint-initdb.d/ — the bitnami entrypoint
# runs these scripts against a TEMPORARY server and then restarts for real,
# so ALTER SYSTEM settings (which require a restart) are live on the real
# boot. archive_command copies WAL into the shared /wal-archive volume; the
# postgres-walg sidecar pushes from there to object storage (the DB
# container needs no wal-g binary).
set -euo pipefail

psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
ALTER SYSTEM SET archive_mode = 'on';
ALTER SYSTEM SET archive_command = 'test ! -f /wal-archive/%f && cp %p /wal-archive/%f';
ALTER SYSTEM SET archive_timeout = '60s';
-- Restore-from-archive hint (documented; only used with restore_command set):
ALTER SYSTEM SET wal_level = 'replica';
SQL
echo "[wal-g] WAL archiving enabled (archive_command → /wal-archive, sidecar pushes)"
