#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# dr-drill.sh — measured RPO/RTO disaster-recovery drill (W36, 2026-12-04)
#
# Complements scripts/backup-restore-rehearsal.sh (which proves dump/restore
# integrity) by MEASURING the two recovery budgets against real signals:
#
#   RPO (Recovery Point Objective): how much data we would lose right now.
#     Measured as `now - last completed WAL-G backup` (the largest window of
#     unarchived change possible). Source: wal-g backup-list JSON or, when
#     WALG unavailable, the newest file under $PG_BACKUP_DIR.
#
#   RTO (Recovery Time Objective): how long a real restore takes.
#     Measured by timing an actual restore of the newest backup into a
#     scratch database (never the primary), then validating row counts on
#     users/policies/claims/refunds.
#
# Budgets (env-overridable): RPO_BUDGET_SECONDS=900 (15 min),
# RTO_BUDGET_SECONDS=3600 (1 h). Any breach exits non-zero and writes a loud
# report. Refuses to touch a primary-looking database (localhost guard, same
# pattern as backup-restore-rehearsal.sh).
#
# Output: JSON report at $DRILL_REPORT (default /tmp/dr-drill-report.json).
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

RPO_BUDGET_SECONDS="${RPO_BUDGET_SECONDS:-900}"
RTO_BUDGET_SECONDS="${RTO_BUDGET_SECONDS:-3600}"
DRILL_REPORT="${DRILL_REPORT:-/tmp/dr-drill-report.json}"
PG_BACKUP_DIR="${PG_BACKUP_DIR:-}"
SCRATCH_DB_URL="${SCRATCH_DB_URL:-postgres://postgres:postgres@127.0.0.1:5433/dr_scratch}"

log() { echo "[dr-drill] $*" >&2; }
fail() { log "FAIL: $*"; exit 1; }

# ── RPO measurement ─────────────────────────────────────────────────────────
measure_rpo() {
  local newest_epoch=""
  if command -v wal-g >/dev/null 2>&1 && [[ -n "${WALG_S3_PREFIX:-}" ]]; then
    # wal-g backup-list --json gives time fields; newest finished backup wins.
    newest_epoch=$(wal-g backup-list --json 2>/dev/null \
      | python3 -c 'import json,sys; bs=json.load(sys.stdin); print(max(b["time"] for b in bs) if bs else "")' \
      | python3 -c 'import sys,datetime; s=sys.stdin.read().strip(); print(int(datetime.datetime.fromisoformat(s.replace("Z","+00:00")).timestamp()) if s else "")') || true
  fi
  if [[ -z "$newest_epoch" && -n "$PG_BACKUP_DIR" ]]; then
    newest_epoch=$(find "$PG_BACKUP_DIR" -type f -printf '%T@\n' 2>/dev/null | sort -nr | head -1 | cut -d. -f1) || true
  fi
  if [[ -z "$newest_epoch" ]]; then
    fail "RPO unmeasurable: no wal-g backup-list and no PG_BACKUP_DIR — refusing to guess (honest-noop)."
  fi
  echo $(( $(date +%s) - newest_epoch ))
}

# ── RTO measurement ─────────────────────────────────────────────────────────
measure_rto() {
  # localhost guard — never restore over a primary
  host=$(echo "$SCRATCH_DB_URL" | sed -E 's#.*@([^:/]+).*#\1#')
  [[ "$host" == "127.0.0.1" || "$host" == "localhost" ]] || fail "SCRATCH_DB_URL host '$host' is not localhost — drill restores only into local scratch DBs."
  local start end
  start=$(date +%s)
  # Use the existing rehearsal restore path (proven) against the scratch DB.
  DATABASE_URL="$SCRATCH_DB_URL" CONFIRM_DESTROY=YES \
    bash scripts/backup-restore-rehearsal.sh
  end=$(date +%s)
  echo $(( end - start ))
}

RPO=$(measure_rpo); log "RPO measured: ${RPO}s (budget ${RPO_BUDGET_SECONDS}s)"
RTO=$(measure_rto); log "RTO measured: ${RTO}s (budget ${RTO_BUDGET_SECONDS}s)"

RPO_OK=$([ "$RPO" -le "$RPO_BUDGET_SECONDS" ] && echo true || echo false)
RTO_OK=$([ "$RTO" -le "$RTO_BUDGET_SECONDS" ] && echo true || echo false)

python3 - "$DRILL_REPORT" "$RPO" "$RPO_BUDGET_SECONDS" "$RPO_OK" "$RTO" "$RTO_BUDGET_SECONDS" "$RTO_OK" <<'PY'
import json, sys, datetime
path, rpo, rpo_b, rpo_ok, rto, rto_b, rto_ok = sys.argv[1:8]
report = {
  "drill_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
  "rpo_seconds": int(rpo), "rpo_budget_seconds": int(rpo_b), "rpo_ok": rpo_ok == "true",
  "rto_seconds": int(rto), "rto_budget_seconds": int(rto_b), "rto_ok": rto_ok == "true",
  "overall": "PASS" if rpo_ok == "true" and rto_ok == "true" else "FAIL",
}
json.dump(report, open(path, "w"), indent=2)
print(f"[dr-drill] report: {report['overall']} -> {path}", flush=True)
PY

[[ "$RPO_OK" == "true" && "$RTO_OK" == "true" ]] || fail "budget breach (see $DRILL_REPORT)"
log "PASS: RPO ${RPO}s <= ${RPO_BUDGET_SECONDS}s, RTO ${RTO}s <= ${RTO_BUDGET_SECONDS}s"
