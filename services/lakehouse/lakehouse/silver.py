"""Silver conformer: SCD-aware merges from bronze to conformed policy/claim/payment."""
# 2026-12-02 W17-A

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from typing import Any

import pandas as pd
from deltalake import DeltaTable, write_deltalake

logger = logging.getLogger("lakehouse.silver")


def _load_bronze_events(table_path: str, storage_options: dict[str, str],
                        since: datetime, event_types: list[str]) -> pd.DataFrame:
    try:
        dt = DeltaTable(table_path, storage_options=storage_options)
        df = dt.to_pandas()
    except Exception as e:
        logger.warning("Bronze table not found at %s: %s", table_path, e)
        return pd.DataFrame()
    if df.empty:
        return df
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    df = df[df["timestamp"] >= since]
    df = df[df["event_type"].isin(event_types)]
    return df


def _extract_payload(df: pd.DataFrame) -> pd.DataFrame:
    records = []
    for _, row in df.iterrows():
        try:
            payload = json.loads(row["payload_json"])
        except Exception:
            payload = {}
        payload["_event_timestamp"] = row["timestamp"]
        payload["_event_type"] = row["event_type"]
        records.append(payload)
    return pd.DataFrame(records)


def _scd_merge(new_df: pd.DataFrame, existing_path: str, storage_options: dict[str, str],
               key_cols: list[str], schema: Any) -> int:
    if new_df.empty:
        return 0
    now = datetime.now(timezone.utc)
    new_df["scd_valid_from"] = now
    new_df["scd_valid_to"] = pd.Timestamp("9999-12-31", tz="UTC")
    new_df["scd_is_current"] = True
    try:
        existing = DeltaTable(existing_path, storage_options=storage_options).to_pandas()
    except Exception:
        existing = pd.DataFrame()
    if not existing.empty:
        keys = new_df[key_cols].drop_duplicates()
        merged = existing.merge(keys, on=key_cols, how="left", indicator=True)
        to_close = merged[merged["_merge"] == "both"].index
        existing.loc[to_close, "scd_valid_to"] = now
        existing.loc[to_close, "scd_is_current"] = False
        combined = pd.concat([existing, new_df], ignore_index=True)
    else:
        combined = new_df
    write_deltalake(existing_path, combined, mode="overwrite", storage_options=storage_options)
    return len(new_df)


def conform_policy(config: Any, checkpoint_store: Any) -> int:
    cp = checkpoint_store.get("silver_policy", "silver.policy")
    since = cp.checkpoint if cp else datetime.min.replace(tzinfo=timezone.utc)
    df = _load_bronze_events(config.bronze_table_path, config.delta_storage_options(), since,
                             ["policy.created", "policy.renewed", "policy.cancelled", "policy.endorsed"])
    if df.empty:
        logger.info("Silver policy: no new events since %s", since)
        return 0
    payloads = _extract_payload(df)
    if payloads.empty:
        return 0
    rows = []
    for _, p in payloads.iterrows():
        rows.append({
            "policy_no": str(p.get("policy_no") or p.get("policy_id") or ""),
            "customer_id": str(p.get("customer_id") or ""),
            "product_type": str(p.get("product_type") or ""),
            "premium": float(p.get("premium") or 0),
            "currency": str(p.get("currency") or "NGN"),
            "effective_date": pd.to_datetime(p.get("effective_date") or p.get("effective_from") or "1970-01-01").date(),
            "expiry_date": pd.to_datetime(p.get("expiry_date") or "9999-12-31").date(),
            "status": str(p.get("status") or "active"),
            "event_timestamp": p["_event_timestamp"],
        })
    new_df = pd.DataFrame(rows)
    from lakehouse.config import LakehouseConfig
    written = _scd_merge(new_df, config.silver_policy_path, config.delta_storage_options(), ["policy_no"], None)
    checkpoint_store.save("silver_policy", "silver.policy", datetime.now(timezone.utc), written, success=True)
    return written


def conform_claim(config: Any, checkpoint_store: Any) -> int:
    cp = checkpoint_store.get("silver_claim", "silver.claim")
    since = cp.checkpoint if cp else datetime.min.replace(tzinfo=timezone.utc)
    df = _load_bronze_events(config.bronze_table_path, config.delta_storage_options(), since,
                             ["claim.notified", "claim.triaged", "claim.decided", "claim.paid", "claim.closed"])
    if df.empty:
        logger.info("Silver claim: no new events since %s", since)
        return 0
    payloads = _extract_payload(df)
    if payloads.empty:
        return 0
    rows = []
    for _, p in payloads.iterrows():
        rows.append({
            "claim_no": str(p.get("claim_no") or p.get("claim_id") or ""),
            "policy_no": str(p.get("policy_no") or p.get("policy_id") or ""),
            "customer_id": str(p.get("customer_id") or ""),
            "claim_type": str(p.get("claim_type") or ""),
            "claim_amount": float(p.get("claim_amount") or p.get("amount") or 0),
            "currency": str(p.get("currency") or "NGN"),
            "status": str(p.get("status") or "notified"),
            "decision": str(p.get("decision") or ""),
            "approved_amount": float(p.get("approved_amount") or 0),
            "notification_date": pd.to_datetime(p.get("event_date") or p.get("notification_date") or "1970-01-01").date(),
            "decision_date": pd.to_datetime(p.get("decision_date") or "1970-01-01").date() if p.get("decision_date") else None,
            "payment_date": pd.to_datetime(p.get("payment_date") or "1970-01-01").date() if p.get("payment_date") else None,
            "event_timestamp": p["_event_timestamp"],
        })
    new_df = pd.DataFrame(rows)
    written = _scd_merge(new_df, config.silver_claim_path, config.delta_storage_options(), ["claim_no"], None)
    checkpoint_store.save("silver_claim", "silver.claim", datetime.now(timezone.utc), written, success=True)
    return written


def conform_payment(config: Any, checkpoint_store: Any) -> int:
    cp = checkpoint_store.get("silver_payment", "silver.payment")
    since = cp.checkpoint if cp else datetime.min.replace(tzinfo=timezone.utc)
    df = _load_bronze_events(config.bronze_table_path, config.delta_storage_options(), since,
                             ["payment.processed", "claim.paid"])
    if df.empty:
        logger.info("Silver payment: no new events since %s", since)
        return 0
    payloads = _extract_payload(df)
    if payloads.empty:
        return 0
    rows = []
    for _, p in payloads.iterrows():
        rows.append({
            "payment_id": str(p.get("payment_id") or p.get("paymentId") or ""),
            "claim_no": str(p.get("claim_no") or p.get("claim_id") or ""),
            "policy_no": str(p.get("policy_no") or p.get("policy_id") or ""),
            "amount": float(p.get("amount") or 0),
            "currency": str(p.get("currency") or "NGN"),
            "method": str(p.get("method") or ""),
            "status": str(p.get("status") or "completed"),
            "payment_date": pd.to_datetime(p.get("payment_date") or p.get("completed_at") or "1970-01-01").date(),
            "event_timestamp": p["_event_timestamp"],
        })
    new_df = pd.DataFrame(rows)
    written = _scd_merge(new_df, config.silver_payment_path, config.delta_storage_options(), ["payment_id"], None)
    checkpoint_store.save("silver_payment", "silver.payment", datetime.now(timezone.utc), written, success=True)
    return written
