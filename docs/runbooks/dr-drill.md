# DR Drill Runbook — measured RPO/RTO (W36, 2026-12-04)

## What it is
`scripts/dr/drill.sh` turns disaster recovery from a checkbox into a
**measured** exercise. It computes both budgets against real signals and
fails loudly on breach:

| Budget | Default | Measured from |
|---|---|---|
| RPO (data-loss window) | 900 s (15 min) | `now − newest completed WAL-G backup` (or newest file under `PG_BACKUP_DIR`) |
| RTO (restore time) | 3 600 s (1 h) | wall-clock of a real restore into a **scratch** database, reusing the proven `scripts/backup-restore-rehearsal.sh` path |

## Prerequisites
- WAL-G sidecar configured per `docs/pitr-wal-g-runbook.md` (`WALG_S3_PREFIX` set), **or** `PG_BACKUP_DIR` pointing at the scheduled pg_backup output.
- A scratch Postgres 16 at `SCRATCH_DB_URL` (localhost only — the script refuses remote hosts).
- `CONFIRM_DESTROY=YES` semantics are inherited from the rehearsal script; the drill never touches the primary.

## Running
```bash
# quarterly manual drill (also runs in CI on demand)
SCRATCH_DB_URL=postgres://postgres:postgres@127.0.0.1:5433/dr_scratch \
  bash scripts/dr/drill.sh
```
Output: JSON report at `$DRILL_REPORT` (default `/tmp/dr-drill-report.json`) —
`{drill_at, rpo_seconds, rpo_ok, rto_seconds, rto_ok, overall}`.

## Reading the result
- `overall: PASS` — both budgets met. File the report in the compliance evidence pack.
- `overall: FAIL` with `rpo_ok: false` — the backup cadence is too loose or the WAL archive is lagging; check wal-g sidecar logs and `pg_backup.sh` cron.
- `overall: FAIL` with `rto_ok: false` — restore speed is the bottleneck; rehearse more often, consider PITR base-backup frequency increase, and review instance size.

## Honest-noop guarantees
- If RPO cannot be measured (no wal-g and no backup dir), the drill **fails**
  rather than guessing — an unmeasurable recovery point is itself a finding.
- No data is ever restored into a non-localhost host.
