"""optimize.py — 2026-12-04 (W35, W31-deferred): Delta table OPTIMIZE +
VACUUM cron. Small-file compaction on every Gold table; VACUUM honours the
7-day retention floor (audit reproducibility — never vacuum inside the
window a rerun may need).
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone

logger = logging.getLogger("lakehouse.optimize")

GOLD_TABLES = [
    "gold_claim_outcomes",
    "gold_pricing_adequacy",
    "gold_fraud_labeled",
    "gold_churn_cohorts",
    "gold_uw_rule_hits",
    "d7_decline_mix",
    "d8_eshare_gaming",
    "d9_partner_stp",
    "d10_complaints",
    "d11_recovery_pipeline",
    "d12_persistency",
]

VACUUM_RETENTION_HOURS = 168  # 7 days


def run_optimize(gold_root: str | None = None) -> dict[str, str]:
    """OPTIMIZE + VACUUM each Gold Delta table. Per-table failures are
    logged and reported, never swallowed silently (a corrupt table must
    page, not vanish)."""
    from deltalake import DeltaTable

    root = gold_root or os.environ.get("LAKEHOUSE_GOLD_ROOT", "s3://lakehouse/gold")
    results: dict[str, str] = {}
    for name in GOLD_TABLES:
        path = f"{root.rstrip('/')}/{name}"
        try:
            dt = DeltaTable(path)
            metrics = dt.optimize.compact()
            dt.vacuum(retention_hours=VACUUM_RETENTION_HOURS, enforce_retention_duration=True, dry_run=False)
            results[name] = f"ok files_removed={metrics.get('numFilesRemoved', '?')}"
            logger.info("optimize %s: %s", name, results[name])
        except Exception as exc:  # noqa: BLE001 — per-table isolation, reported
            results[name] = f"error: {exc}"
            logger.error("optimize %s FAILED: %s", name, exc)
    results["_run_at"] = datetime.now(timezone.utc).isoformat()
    return results


if __name__ == "__main__":
    import json

    print(json.dumps(run_optimize(), indent=2))
