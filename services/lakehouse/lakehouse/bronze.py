"""Bronze writer: consumes Kafka domain events, appends to Delta bronze.events."""
# 2026-12-02 W17-A

from __future__ import annotations

import json
import logging
import time
from datetime import datetime, timezone
from typing import Any

import pandas as pd
import pyarrow as pa
from deltalake import DeltaTable, write_deltalake

logger = logging.getLogger("lakehouse.bronze")

BRONZE_SCHEMA = pa.schema([
    pa.field("event_id", pa.string()),
    pa.field("event_type", pa.string()),
    pa.field("producing_service", pa.string()),
    pa.field("schema_version", pa.string()),
    pa.field("correlation_id", pa.string()),
    pa.field("causation_id", pa.string()),
    pa.field("timestamp", pa.timestamp("us", "UTC")),
    pa.field("event_date", pa.date32()),
    pa.field("topic", pa.string()),
    pa.field("partition", pa.int32()),
    pa.field("offset", pa.int64()),
    pa.field("payload_json", pa.string()),
    pa.field("envelope_json", pa.string()),
    pa.field("ingested_at", pa.timestamp("us", "UTC")),
])


def _parse_envelope(raw: bytes) -> dict[str, Any]:
    obj = json.loads(raw)
    event_id = obj.get("event_id") or obj.get("id") or ""
    event_type = obj.get("event_type") or obj.get("type") or ""
    producing_service = obj.get("producing_service") or obj.get("source") or obj.get("source_service") or ""
    schema_version = obj.get("schema_version") or obj.get("version") or ""
    correlation_id = obj.get("correlation_id") or obj.get("correlationId") or ""
    causation_id = obj.get("causation_id") or obj.get("causationId") or ""
    ts_raw = obj.get("timestamp") or obj.get("ts") or time.time()
    if isinstance(ts_raw, (int, float)):
        if ts_raw > 1e11:
            ts_raw = ts_raw / 1000.0
        ts = datetime.fromtimestamp(ts_raw, tz=timezone.utc)
    else:
        ts = pd.to_datetime(ts_raw, utc=True).to_pydatetime()
    payload = obj.get("payload", {})
    return {
        "event_id": event_id, "event_type": event_type,
        "producing_service": producing_service, "schema_version": schema_version,
        "correlation_id": correlation_id, "causation_id": causation_id,
        "timestamp": ts, "event_date": ts.date(),
        "payload_json": json.dumps(payload, default=str),
        "envelope_json": json.dumps(obj, default=str),
    }


def append_to_bronze(records: list[dict[str, Any]], table_path: str,
                     storage_options: dict[str, str]) -> int:
    if not records:
        return 0
    df = pd.DataFrame(records)
    for col in ("timestamp", "ingested_at"):
        if col in df.columns and df[col].dtype.kind != "M":
            df[col] = pd.to_datetime(df[col], utc=True)
    df = df.drop_duplicates(subset=["topic", "partition", "offset"], keep="last")
    try:
        dt = DeltaTable(table_path, storage_options=storage_options)
        existing = dt.to_pandas(columns=["topic", "partition", "offset"])
        if not existing.empty:
            merged = df.merge(existing, on=["topic", "partition", "offset"], how="left", indicator=True)
            df = merged[merged["_merge"] == "left_only"].drop(columns=["_merge"])
    except Exception:
        pass
    if df.empty:
        logger.info("Bronze append: all %d records already present (idempotent)", len(records))
        return 0
    write_deltalake(table_path, df, partition_by=["event_date"], mode="append", storage_options=storage_options)
    logger.info("Bronze append: wrote %d new rows", len(df))
    return len(df)


def consume_kafka_to_bronze(config: Any, checkpoint_store: Any,
                            max_messages: int | None = None, timeout_ms: int = 30000) -> int:
    try:
        from confluent_kafka import Consumer, KafkaError, KafkaException
    except ImportError as e:
        raise RuntimeError("confluent-kafka not installed — bronze consumer unavailable") from e
    consumer = Consumer({
        "bootstrap.servers": config.kafka_brokers,
        "group.id": config.kafka_group_id,
        "auto.offset.reset": "earliest",
        "enable.auto.commit": False,
    })
    try:
        consumer.subscribe(config.kafka_topics)
    except KafkaException as e:
        raise RuntimeError(f"Kafka unavailable — cannot subscribe: {e}") from e
    total = 0
    batch: list[dict[str, Any]] = []
    last_checkpoint = checkpoint_store.get("bronze_writer", "bronze.events")
    since = last_checkpoint.checkpoint if last_checkpoint else datetime.min.replace(tzinfo=timezone.utc)
    try:
        while True:
            msg = consumer.poll(timeout=1.0)
            if msg is None:
                if batch:
                    break
                continue
            if msg.error():
                if msg.error().code() == KafkaError._PARTITION_EOF:
                    continue
                raise KafkaException(msg.error())
            envelope = _parse_envelope(msg.value())
            envelope["topic"] = msg.topic()
            envelope["partition"] = msg.partition()
            envelope["offset"] = msg.offset()
            envelope["ingested_at"] = datetime.now(timezone.utc)
            if envelope["timestamp"] < since:
                continue
            batch.append(envelope)
            if max_messages and len(batch) >= max_messages:
                break
            if len(batch) >= 1000:
                total += append_to_bronze(batch, config.bronze_table_path, config.delta_storage_options())
                batch = []
    finally:
        if batch:
            total += append_to_bronze(batch, config.bronze_table_path, config.delta_storage_options())
        if total > 0:
            checkpoint_store.save("bronze_writer", "bronze.events", datetime.now(timezone.utc), total, success=True)
        consumer.close()
    return total
