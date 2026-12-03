"""Runner CLI: --job and --since; idempotent, checkpointed."""
# 2026-12-02 W17-A

from __future__ import annotations

import argparse
import logging
import sys
import time
from datetime import datetime, timezone

from lakehouse.config import LakehouseConfig
from lakehouse.checkpoint import CheckpointStore
from lakehouse.bronze import consume_kafka_to_bronze
from lakehouse.silver import conform_policy, conform_claim, conform_payment
from lakehouse.gold import (
    compute_loss_ratio_mart, compute_claims_kpi, compute_dashboard_metrics,
    sync_dashboard_metrics_to_postgres, update_freshness_metadata,
)
from lakehouse.gold_datasets import BUILDERS as GOLD_DATASET_BUILDERS

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(name)s] %(levelname)s: %(message)s")
logger = logging.getLogger("lakehouse.runner")

JOBS: dict[str, str] = {
    "bronze": "Consume Kafka → bronze.events",
    "silver-policy": "Bronze → silver.policy conformed",
    "silver-claim": "Bronze → silver.claim conformed",
    "silver-payment": "Bronze → silver.payment conformed",
    "gold-loss-ratio": "Silver → gold.loss_ratio_mart",
    "gold-claims-kpi": "Silver → gold.claims_kpi (D1–D6)",
    "gold-dashboard": "KPI + loss-ratio → gold.lakehouse_gold_dashboard (Delta)",
    "sync-dashboard": "Gold Delta → Postgres lakehouse_gold_dashboard (W14 owns dashboard_metrics)",
    "freshness": "Update gold_freshness metadata",
    # W32 (2026-12-03): model-ready gold training sets. Deliberately NOT part
    # of "all" — these are offline learning jobs, run on their own schedule.
    "gold-datasets": "Postgres → gold model-ready training sets (claim outcomes, pricing adequacy, fraud labeled, churn cohorts, UW rule hits)",
    # W35 (2026-12-04, W31-deferred): D7–D12 dashboard marts + Delta optimize.
    "gold-marts-d7-d12": "Postgres → gold D7–D12 marts (declines, E-share, partner STP, complaints, recovery, persistency)",
    "optimize": "Delta OPTIMIZE + VACUUM on all gold tables (168h retention floor)",
    "all": "Run bronze → silver → gold → sync → freshness",
}


def _parse_since(val: str | None) -> datetime:
    if val is None:
        return datetime.min.replace(tzinfo=timezone.utc)
    for fmt in ("%Y-%m-%d", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%SZ"):
        try:
            return datetime.strptime(val, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    raise ValueError(f"Cannot parse --since={val}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Lakehouse medallion runner")
    parser.add_argument("--job", required=True, choices=list(JOBS.keys()), help="Job to run")
    parser.add_argument("--since", default=None, help="ISO date/datetime to resume from")
    parser.add_argument("--max-messages", type=int, default=None, help="Max Kafka messages (bronze only)")
    args = parser.parse_args(argv)
    config = LakehouseConfig.from_env()
    store = CheckpointStore(config.postgres_dsn)
    since = _parse_since(args.since)
    if args.since is None and args.job != "all":
        cp = store.get(args.job, args.job.replace("-", "."))
        if cp and cp.success:
            since = cp.checkpoint
            logger.info("Resuming %s from checkpoint %s", args.job, since)
    start_time = time.time()
    total_rows = 0
    try:
        if args.job in ("bronze", "all"):
            logger.info("Running bronze writer...")
            total_rows += consume_kafka_to_bronze(config, store, max_messages=args.max_messages)
        if args.job in ("silver-policy", "all"):
            logger.info("Running silver policy conformer...")
            total_rows += conform_policy(config, store)
        if args.job in ("silver-claim", "all"):
            logger.info("Running silver claim conformer...")
            total_rows += conform_claim(config, store)
        if args.job in ("silver-payment", "all"):
            logger.info("Running silver payment conformer...")
            total_rows += conform_payment(config, store)
        if args.job in ("gold-loss-ratio", "all"):
            logger.info("Running gold loss-ratio mart...")
            total_rows += compute_loss_ratio_mart(config, store)
        if args.job in ("gold-claims-kpi", "all"):
            logger.info("Running gold claims KPI...")
            total_rows += compute_claims_kpi(config, store, as_of=datetime.now(timezone.utc))
        if args.job in ("gold-dashboard", "all"):
            logger.info("Running gold dashboard metrics...")
            total_rows += compute_dashboard_metrics(config, store)
        if args.job in ("sync-dashboard", "all"):
            logger.info("Syncing dashboard metrics to Postgres...")
            total_rows += sync_dashboard_metrics_to_postgres(config, store)
        if args.job in ("freshness", "all"):
            logger.info("Updating freshness metadata...")
            total_rows += update_freshness_metadata(config, store)
        # W32 (2026-12-03): deliberately excluded from "all" — offline learning.
        if args.job == "gold-datasets":
            for name, builder in GOLD_DATASET_BUILDERS.items():
                logger.info("Building gold dataset %s...", name)
                total_rows += builder(config)
        # W35 (2026-12-04): D7–D12 marts read Postgres directly (the
        # authoritative store) and merge into the gold Delta layer.
        if args.job == "gold-marts-d7-d12":
            from lakehouse.gold import _merge_delta_incremental
            from lakehouse.marts_d7_d12 import MART_BUILDERS, _pg_conn

            week_ending = datetime.now(timezone.utc).date().isoformat()
            conn = _pg_conn()
            try:
                for name, builder in MART_BUILDERS.items():
                    logger.info("Building mart %s for week ending %s...", name, week_ending)
                    df = builder(conn, week_ending)
                    # Merge key per mart: week_ending + the mart's natural
                    # dimension (idempotent re-runs of the same week).
                    dim_cols = [c for c in df.columns if c != "week_ending"]
                    df = df.copy()
                    df["mart_key"] = df["week_ending"].astype(str) + "|" + (
                        df[dim_cols[0]].astype(str) if dim_cols else ""
                    )
                    rows = _merge_delta_incremental(
                        f"{config.gold_root.rstrip('/')}/{name}" if hasattr(config, "gold_root")
                        else f"s3://lakehouse/gold/{name}",
                        df, "mart_key", config.delta_storage_options(),
                    )
                    total_rows += rows
            finally:
                conn.close()
        if args.job == "optimize":
            from lakehouse.optimize import run_optimize

            results = run_optimize()
            total_rows += sum(1 for v in results.values() if str(v).startswith("ok"))
    except Exception as e:
        duration_ms = int((time.time() - start_time) * 1000)
        store.save(args.job, args.job.replace("-", "."), since, total_rows,
                   duration_ms=duration_ms, success=False, error_msg=str(e))
        logger.error("Job %s failed after %d ms: %s", args.job, duration_ms, e)
        raise
    duration_ms = int((time.time() - start_time) * 1000)
    store.save(args.job, args.job.replace("-", "."), datetime.now(timezone.utc), total_rows,
               duration_ms=duration_ms, success=True)
    logger.info("Job %s completed in %d ms, %d rows", args.job, duration_ms, total_rows)
    return 0


if __name__ == "__main__":
    sys.exit(main())
