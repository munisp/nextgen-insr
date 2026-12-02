"""Lakehouse configuration — fail-closed when MinIO/Kafka absent."""
# 2026-12-02 W17-A

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class LakehouseConfig:
    s3_endpoint: str
    s3_access_key: str
    s3_secret_key: str
    s3_region: str
    bronze_bucket: str
    silver_bucket: str
    gold_bucket: str
    kafka_brokers: str
    kafka_group_id: str
    kafka_topics: list[str]
    postgres_dsn: str
    bronze_table_path: str
    silver_policy_path: str
    silver_claim_path: str
    silver_payment_path: str
    gold_loss_ratio_path: str
    gold_claims_kpi_path: str
    gold_dashboard_metrics_path: str
    gold_freshness_path: str

    @classmethod
    def from_env(cls) -> "LakehouseConfig":
        required = {
            "LAKEHOUSE_S3_ENDPOINT",
            "LAKEHOUSE_S3_ACCESS_KEY",
            "LAKEHOUSE_S3_SECRET_KEY",
        }
        missing = required - set(os.environ.keys())
        if missing:
            raise RuntimeError(
                f"Lakehouse config missing required env vars: {missing}. "
                "Set LAKEHOUSE_S3_ENDPOINT, LAKEHOUSE_S3_ACCESS_KEY, LAKEHOUSE_S3_SECRET_KEY."
            )
        endpoint = os.environ["LAKEHOUSE_S3_ENDPOINT"]
        if not endpoint.startswith("http"):
            endpoint = f"http://{endpoint}"
        return cls(
            s3_endpoint=endpoint,
            s3_access_key=os.environ["LAKEHOUSE_S3_ACCESS_KEY"],
            s3_secret_key=os.environ["LAKEHOUSE_S3_SECRET_KEY"],
            s3_region=os.environ.get("LAKEHOUSE_S3_REGION", "us-east-1"),
            bronze_bucket=os.environ.get("LAKEHOUSE_BRONZE_BUCKET", "bronze"),
            silver_bucket=os.environ.get("LAKEHOUSE_SILVER_BUCKET", "silver"),
            gold_bucket=os.environ.get("LAKEHOUSE_GOLD_BUCKET", "gold"),
            kafka_brokers=os.environ.get("KAFKA_BROKERS", "kafka:9092"),
            kafka_group_id=os.environ.get("KAFKA_GROUP_ID", "lakehouse-bronze-writer"),
            kafka_topics=os.environ.get(
                "KAFKA_TOPICS",
                "policy.created,policy.renewed,policy.cancelled,"
                "claim.notified,claim.triaged,claim.decided,claim.paid,claim.closed,"
                "payment.processed,reserve.changed",
            ).split(","),
            postgres_dsn=os.environ.get(
                "POSTGRES_DSN",
                "postgresql://postgres:postgres@localhost:5432/insuretech",
            ),
            bronze_table_path=os.environ.get("LAKEHOUSE_BRONZE_PATH", "s3://bronze/events"),
            silver_policy_path=os.environ.get("LAKEHOUSE_SILVER_POLICY_PATH", "s3://silver/policy"),
            silver_claim_path=os.environ.get("LAKEHOUSE_SILVER_CLAIM_PATH", "s3://silver/claim"),
            silver_payment_path=os.environ.get("LAKEHOUSE_SILVER_PAYMENT_PATH", "s3://silver/payment"),
            gold_loss_ratio_path=os.environ.get("LAKEHOUSE_GOLD_LOSS_RATIO_PATH", "s3://gold/loss_ratio_mart"),
            gold_claims_kpi_path=os.environ.get("LAKEHOUSE_GOLD_CLAIMS_KPI_PATH", "s3://gold/claims_kpi"),
            gold_dashboard_metrics_path=os.environ.get("LAKEHOUSE_GOLD_DASHBOARD_PATH", "s3://gold/dashboard_metrics"),
            gold_freshness_path=os.environ.get("LAKEHOUSE_GOLD_FRESHNESS_PATH", "s3://gold/freshness_metadata"),
        )

    def delta_storage_options(self) -> dict[str, str]:
        return {
            "AWS_ACCESS_KEY_ID": self.s3_access_key,
            "AWS_SECRET_ACCESS_KEY": self.s3_secret_key,
            "AWS_ENDPOINT_URL": self.s3_endpoint,
            "AWS_REGION": self.s3_region,
            "AWS_ALLOW_HTTP": "true",
            "AWS_S3_ALLOW_UNSAFE_RENAME": "true",
        }
