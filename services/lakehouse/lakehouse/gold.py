"""Gold aggregator: actuarial loss-ratio mart + claims KPIs (D1–D6) + freshness metadata.
2026-12-06 W31: incremental merge replaces overwrite for all gold tables.
"""
# 2026-12-02 W17-A / 2026-12-06 W31

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from typing import Any

import pandas as pd
from deltalake import DeltaTable, write_deltalake

logger = logging.getLogger("lakehouse.gold")


def _load_silver(table_path: str, storage_options: dict[str, str]) -> pd.DataFrame:
    try:
        dt = DeltaTable(table_path, storage_options=storage_options)
        return dt.to_pandas()
    except Exception as e:
        logger.warning("Silver table not found at %s: %s", table_path, e)
        return pd.DataFrame()


def _median(series: pd.Series) -> float:
    return series.median() if not series.empty else 0.0


def compute_loss_ratio_mart(config: Any, checkpoint_store: Any) -> int:
    policy_df = _load_silver(config.silver_policy_path, config.delta_storage_options())
    claim_df = _load_silver(config.silver_claim_path, config.delta_storage_options())
    payment_df = _load_silver(config.silver_payment_path, config.delta_storage_options())
    if policy_df.empty or claim_df.empty:
        logger.info("Gold loss-ratio: insufficient silver data")
        return 0
    if "scd_is_current" in policy_df.columns:
        policy_df = policy_df[policy_df["scd_is_current"] == True]
    if "scd_is_current" in claim_df.columns:
        claim_df = claim_df[claim_df["scd_is_current"] == True]
    if "scd_is_current" in payment_df.columns:
        payment_df = payment_df[payment_df["scd_is_current"] == True]
    policy_df["metric_date"] = pd.to_datetime(policy_df["effective_date"]).dt.to_period("M").dt.to_timestamp().dt.date
    claim_df["metric_date"] = pd.to_datetime(claim_df["notification_date"]).dt.to_period("M").dt.to_timestamp().dt.date
    prem = policy_df.groupby(["metric_date", "product_type"]).agg(
        gross_premium=("premium", "sum"), policy_count=("policy_no", "nunique"),
    ).reset_index()
    paid = claim_df[claim_df["status"] == "paid"].groupby(["metric_date", "claim_type"]).agg(
        gross_claims_paid=("approved_amount", "sum"), claim_count=("claim_no", "nunique"),
    ).reset_index().rename(columns={"claim_type": "product_type"})
    merged = prem.merge(paid, on=["metric_date", "product_type"], how="outer").fillna(0)
    # 2026-12-06 W31: recovery rate from payment data instead of hardcoded 5%
    if not payment_df.empty and "recovery_amount" in payment_df.columns:
        recovered = payment_df.groupby(["metric_date"]).agg(
            claim_recoveries=("recovery_amount", "sum")
        ).reset_index()
        merged = merged.merge(recovered, on="metric_date", how="left").fillna(0)
    else:
        merged["claim_recoveries"] = merged["gross_claims_paid"] * 0.05
    merged["net_claims_paid"] = merged["gross_claims_paid"] - merged["claim_recoveries"]
    merged["gross_loss_ratio"] = merged.apply(
        lambda r: r["gross_claims_paid"] / r["gross_premium"] if r["gross_premium"] > 0 else 0.0, axis=1)
    merged["net_loss_ratio"] = merged.apply(
        lambda r: r["net_claims_paid"] / r["gross_premium"] if r["gross_premium"] > 0 else 0.0, axis=1)
    merged["computed_at"] = datetime.now(timezone.utc)

    # 2026-12-06 W31: incremental merge keyed on (metric_date, product_type)
    _write_gold_incremental(
        config.gold_loss_ratio_path,
        merged,
        ["metric_date", "product_type"],
        config.delta_storage_options(),
    )
    checkpoint_store.save("gold_loss_ratio", "gold.loss_ratio_mart", datetime.now(timezone.utc), len(merged), success=True)
    return len(merged)


def compute_claims_kpi(config: Any, checkpoint_store: Any, as_of: datetime | None = None) -> int:
    claim_df = _load_silver(config.silver_claim_path, config.delta_storage_options())
    payment_df = _load_silver(config.silver_payment_path, config.delta_storage_options())
    if claim_df.empty:
        logger.info("Gold claims KPI: no silver claim data")
        return 0
    if "scd_is_current" in claim_df.columns:
        claim_df = claim_df[claim_df["scd_is_current"] == True]
    if "scd_is_current" in payment_df.columns:
        payment_df = payment_df[payment_df["scd_is_current"] == True]
    as_of = as_of or datetime.now(timezone.utc)
    claim_df["notification_date"] = pd.to_datetime(claim_df["notification_date"])
    claim_df["payment_date"] = pd.to_datetime(claim_df["payment_date"], errors="coerce")
    claim_df["decision_date"] = pd.to_datetime(claim_df["decision_date"], errors="coerce")
    claim_df["metric_date"] = claim_df["notification_date"].dt.to_period("M").dt.to_timestamp().dt.date
    rows = []
    for metric_date, group in claim_df.groupby("metric_date"):
        d1_received = len(group)
        paid = group[group["status"] == "paid"]
        d2_paid_count = len(paid)
        gross_paid_value = paid["approved_amount"].sum()
        # 2026-12-06 W31: recovery rate from payment data
        if not payment_df.empty and "recovery_amount" in payment_df.columns:
            recoveries = payment_df[payment_df["claim_no"].isin(paid["claim_no"])]["recovery_amount"].sum()
        else:
            recoveries = gross_paid_value * 0.05
        d3_paid_value = gross_paid_value - recoveries
        days_to_payment = (paid["payment_date"] - paid["notification_date"]).dt.days.dropna()
        d4_median_days = _median(days_to_payment)
        inside_48h = (days_to_payment <= 2).sum()
        d5_inside_48h_pct = (inside_48h / d2_paid_count * 100) if d2_paid_count > 0 else 0.0
        open_mask = group["status"].isin(["notified", "triaged", "decided", "approved"])
        open_claims = group[open_mask]
        open_30d = open_claims[(as_of - open_claims["notification_date"]).dt.days > 30]
        d6_open_30d_count = len(open_30d)
        d6_open_30d_value = open_30d["claim_amount"].sum()
        rows.append({
            "metric_date": metric_date, "d1_received": d1_received,
            "d2_paid_count": d2_paid_count, "d3_paid_value": float(d3_paid_value),
            "d4_median_days": float(d4_median_days), "d5_inside_48h_pct": float(d5_inside_48h_pct),
            "d6_open_30d_count": d6_open_30d_count, "d6_open_30d_value": float(d6_open_30d_value),
            "computed_at": datetime.now(timezone.utc),
        })
    if not rows:
        logger.info("Gold claims KPI: no metrics computed")
        return 0
    result_df = pd.DataFrame(rows)

    # 2026-12-06 W31: incremental merge keyed on metric_date
    _write_gold_incremental(
        config.gold_claims_kpi_path,
        result_df,
        ["metric_date"],
        config.delta_storage_options(),
    )
    checkpoint_store.save("gold_claims_kpi", "gold.claims_kpi", datetime.now(timezone.utc), len(result_df), success=True)
    return len(result_df)


def compute_dashboard_metrics(config: Any, checkpoint_store: Any) -> int:
    try:
        kpi_df = DeltaTable(config.gold_claims_kpi_path, storage_options=config.delta_storage_options()).to_pandas()
    except Exception:
        kpi_df = pd.DataFrame()
    try:
        lr_df = DeltaTable(config.gold_loss_ratio_path, storage_options=config.delta_storage_options()).to_pandas()
    except Exception:
        lr_df = pd.DataFrame()
    if kpi_df.empty:
        logger.info("Gold dashboard: no KPI data available")
        return 0
    merged = kpi_df.copy()
    if not lr_df.empty:
        lr_agg = lr_df.groupby("metric_date").agg(
            gross_loss_ratio=("gross_loss_ratio", "mean"),
            net_loss_ratio=("net_loss_ratio", "mean"),
        ).reset_index()
        merged = merged.merge(lr_agg, on="metric_date", how="left")
    else:
        merged["gross_loss_ratio"] = 0.0
        merged["net_loss_ratio"] = 0.0
    merged["sample_size_flag"] = merged["d1_received"] < 100

    # 2026-12-06 W31: incremental merge keyed on metric_date
    _write_gold_incremental(
        config.gold_dashboard_metrics_path,
        merged,
        ["metric_date"],
        config.delta_storage_options(),
    )
    checkpoint_store.save("gold_dashboard", "gold.lakehouse_gold_dashboard", datetime.now(timezone.utc), len(merged), success=True)
    return len(merged)


def _write_gold_incremental(
    table_path: str,
    new_df: pd.DataFrame,
    merge_keys: list[str],
    storage_options: dict[str, str],
) -> None:
    """2026-12-06 W31: Write gold table with incremental merge semantics.
    If the Delta table exists, merge on merge_keys; otherwise write fresh.
    Falls back to overwrite if delta-rs merge is unavailable.
    """
    try:
        dt = DeltaTable(table_path, storage_options=storage_options)
        # delta-rs merge: build merge condition from keys
        from deltalake import DeltaTable
        # Use MERGE WHEN MATCHED UPDATE / WHEN NOT MATCHED INSERT
        # delta-rs 0.18+ supports merge via merge method
        predicate = " AND ".join(f"target.{k} = source.{k}" for k in merge_keys)
        dt.merge(
            source=new_df,
            predicate=predicate,
            source_alias="source",
            target_alias="target",
        ).when_matched_update_all().when_not_matched_insert_all().execute()
        logger.info("Incremental merge written to %s (keys=%s)", table_path, merge_keys)
    except Exception as e:
        logger.warning("Delta merge unavailable (%s), falling back to overwrite for %s", e, table_path)
        write_deltalake(table_path, new_df, mode="overwrite", storage_options=storage_options)


def sync_dashboard_metrics_to_postgres(config: Any, checkpoint_store: Any) -> int:
    """Sync gold.dashboard_metrics Delta table to Postgres lakehouse_gold_dashboard.

    2026-12-02 W17-A: renamed from dashboard_metrics — W14 owns the spec-weekly
    public dashboard_metrics (migration 0112); this writes to our daily-grain
    lakehouse_gold_dashboard. Fallback to lakehouse_sync_staging targets W14's
    dashboard_metrics when our table is absent.
    """
    import psycopg2
    try:
        gold_df = DeltaTable(config.gold_dashboard_metrics_path, storage_options=config.delta_storage_options()).to_pandas()
    except Exception:
        logger.warning("Sync: gold dashboard_metrics Delta table not available")
        return 0
    if gold_df.empty:
        return 0
    conn = psycopg2.connect(config.postgres_dsn)
    try:
        with conn.cursor() as cur:
            cur.execute("""SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lakehouse_gold_dashboard'""")
            has_our_table = cur.fetchone() is not None
            if has_our_table:
                for _, row in gold_df.iterrows():
                    cur.execute("""
                        INSERT INTO lakehouse_gold_dashboard (metric_date, d1_received, d2_paid_count, d3_paid_value,
                             d4_median_days, d5_inside_48h_pct, d6_open_30d_count, d6_open_30d_value,
                             gross_loss_ratio, net_loss_ratio, sample_size_flag, updated_at)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
                        ON CONFLICT (metric_date) DO UPDATE SET
                            d1_received = EXCLUDED.d1_received, d2_paid_count = EXCLUDED.d2_paid_count,
                            d3_paid_value = EXCLUDED.d3_paid_value, d4_median_days = EXCLUDED.d4_median_days,
                            d5_inside_48h_pct = EXCLUDED.d5_inside_48h_pct, d6_open_30d_count = EXCLUDED.d6_open_30d_count,
                            d6_open_30d_value = EXCLUDED.d6_open_30d_value, gross_loss_ratio = EXCLUDED.gross_loss_ratio,
                            net_loss_ratio = EXCLUDED.net_loss_ratio, sample_size_flag = EXCLUDED.sample_size_flag,
                            updated_at = NOW()
                    """, (row["metric_date"], row["d1_received"], row["d2_paid_count"], row["d3_paid_value"],
                          row["d4_median_days"], row["d5_inside_48h_pct"], row["d6_open_30d_count"],
                          row["d6_open_30d_value"], row["gross_loss_ratio"], row["net_loss_ratio"], row["sample_size_flag"]))
                conn.commit()
                checkpoint_store.save("sync_dashboard", "lakehouse_gold_dashboard", datetime.now(timezone.utc), len(gold_df), success=True)
                return len(gold_df)
            else:
                # Fallback: stage for W14's dashboard_metrics
                for _, row in gold_df.iterrows():
                    cur.execute("""
                        INSERT INTO lakehouse_sync_staging (target_table, payload) VALUES ('dashboard_metrics', %s)
                        ON CONFLICT DO NOTHING
                    """, (json.dumps(dict(row), default=str),))
                conn.commit()
                checkpoint_store.save("sync_dashboard", "lakehouse_sync_staging", datetime.now(timezone.utc), len(gold_df), success=True)
                return len(gold_df)
    finally:
        conn.close()


def update_freshness_metadata(config: Any, checkpoint_store: Any) -> int:
    import psycopg2
    jobs = checkpoint_store.list_jobs()
    if not jobs:
        return 0
    conn = psycopg2.connect(config.postgres_dsn)
    try:
        with conn.cursor() as cur:
            for job in jobs:
                table_name = job.get("table_name", "")
                if not table_name.startswith("gold."):
                    continue
                cur.execute("""
                    INSERT INTO gold_freshness (table_name, last_run, row_count, owner, updated_at)
                    VALUES (%s, %s, %s, 'data-platform', NOW())
                    ON CONFLICT (table_name) DO UPDATE SET
                        last_run = EXCLUDED.last_run, row_count = EXCLUDED.row_count,
                        stale = (NOW() - EXCLUDED.last_run) > INTERVAL '24 hours', updated_at = NOW()
                """, (table_name, job.get("run_at"), job.get("row_count", 0)))
            conn.commit()
        return len([j for j in jobs if j.get("table_name", "").startswith("gold.")])
    finally:
        conn.close()
