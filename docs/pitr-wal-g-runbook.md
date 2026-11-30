# PITR / WAL-G Runbook — PostgreSQL point-in-time recovery

2026-11-30 (W4-A item 4, infra-audit). This runbook covers the WAL-G
backup/PITR wiring added to `infra/postgres/docker-compose.postgres-ha.yml`
and `k8s/middleware/postgresql.yaml`.

## What exists now (vs before)

- **Before**: `postgresql-backup` CronJob — nightly `pg_dump | gzip` logical
  dump only. No WAL archiving → recovery possible only to the last nightly
  dump (up to 24h of committed transactions lost).
- **Now (this change)**: continuous WAL archiving (`archive_command` →
  shared volume → wal-g sidecar pushes to S3/MinIO) + scheduled full base
  backups (`wal-g backup-push`, default every 86400s, retain 7) → true
  point-in-time recovery to any second within the retained window.

## Why WAL-G (not pgBackRest)

The stack already runs MinIO (S3-compatible object store). WAL-G has
first-class, single-binary S3-compatible support (endpoint override,
path-style) and needs no dedicated repository host. pgBackRest's
repo-host/TLS model adds moving parts for zero gain at this scale. If the
platform later outgrows single-prefix object storage, re-evaluate.

## Build (there is NO official wal-g image)

```bash
# Pinned release; run once per environment, push to the internal registry
git clone --depth 1 --branch v3.0.5 https://github.com/wal-g/wal-g.git
cd wal-g && docker build -t wal-g:3.0.5-local -f docker/ubuntu/Dockerfile .
```

## Credentials

`infra/postgres/walg/walg.env.example` (compose) and the
`walg-credentials` Secret in `k8s/middleware/postgresql.yaml` carry
`REPLACE_ME_*` sentinels only (gitleaks convention). Real values come from
the deploy secret store. **Losing `WALG_LIBSODIUM_KEY` makes every backup
unrecoverable — escrow it like a root key.**

## Activation (one-time)

- **Compose**: fresh clusters self-activate — `walg/wal-g-archive-init.sh`
  runs in `/docker-entrypoint-initdb.d/` on first boot (the bitnami
  entrypoint restarts the server after init scripts, so `archive_mode=on`
  is live immediately). On an EXISTING data volume the init script does
  not re-run: exec the psql block from the script manually and restart
  postgres-0.
- **k8s**: the `postStart` hook runs the `ALTER SYSTEM` statements on every
  pod start (idempotent). `archive_mode` requires a restart to take
  effect → after the first rollout of this manifest, run one more
  `kubectl rollout restart statefulset/postgresql-ha`. After that the
  setting persists (ALTER SYSTEM writes postgresql.auto.conf on the PVC).

## Verification (first deploy, before trusting PITR)

```bash
# WAL files arriving in object storage (prefix per node):
wal-g wal-list | head
# A base backup exists and is complete:
wal-g backup-list
# Force a WAL switch and see the segment appear within ~1 minute:
psql -c "SELECT pg_switch_wal();"
```

## Restore (PITR)

1. Stop writers (scale app/pgpool to 0 or block 5432).
2. Fetch the base backup onto a FRESH data volume:
   `wal-g backup-fetch /bitnami/postgresql/data LATEST`
3. Create `/bitnami/postgresql/data/recovery.signal` and set:
   ```
   restore_command = 'wal-g wal-fetch %f %p'
   recovery_target_time = '2026-11-30 14:32:00+00'   # the PIT moment
   # or: recovery_target_xid / recovery_target_lsn / recovery_target_name
   ```
4. Start postgres; it replays archived WAL to the target and promotes.
5. Verify (`SELECT now(), count(*) FROM policies;`), then re-enable writers
   and confirm the wal-g sidecar resumes (new timeline — WAL-G handles
   timeline switches natively).

## Failover note (HA)

Each node archives to its own prefix (`s3://insureportal-pitr/<node>`).
After a repmgr failover, the NEW primary's sidecar resumes WAL shipping to
its own prefix — restores must consider the prefixes of ALL nodes that
held the primary role in the recovery window (wal-g wal-list per prefix).

## Honest execution statement

Executed in-sandbox for this delivery: compose YAML + k8s YAML parse
checks, runner/archive script `bash -n` syntax checks. NOT executed: a
live backup/restore rehearsal — the sandbox has no MinIO/S3 endpoint and
no 3-node cluster. The restore procedure above is documented, not
rehearsed; the first staging deploy MUST run the Verification block and a
full restore drill before PITR is considered operational.
