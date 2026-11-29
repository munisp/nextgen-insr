"""
Platform Data Ingestion Engine

Pulls real data from the InsureTech platform services for model retraining:
- PostgreSQL (claims, policies, customers)
- Kafka/Fluvio event streams
- REST API endpoints (KYC, fraud alerts)
- Delta Lake feature store

Supports incremental ingestion with watermarking and deduplication.

2026-11-29 (W1-S): SOURCE-LABEL HONESTY FIX (ml-audit §3 "Integrity caveat" /
gap-list #4b-c). Previously every ingest method returned a HARDCODED
`source="postgresql/<table>"` even when the PostgreSQL read had failed and the
data actually came from the lakehouse/synthetic fallback — run_1779711991 was
silently synthetic while logged as "postgresql/claims", and watermarks were
raw epoch floats. Now:
  - `source` reports the ACTUAL path taken: "postgresql/<table>" only when a
    live PostgreSQL read succeeded; otherwise "lakehouse/<feature_set>" with
    `synthetic=True` (the lakehouse feature store is populated by the
    synthetic data generator, not platform ETL) and a populated
    `fallback_reason`;
  - every fallback logs a LOUD warning (logging.WARNING + printed banner in
    `ingest_all`);
  - watermarks are real ISO-8601 timestamps, and the persisted platform
    watermark is advanced ONLY on a successful PostgreSQL ingestion — a
    fallback run must not move the cursor that gates the next live SQL read
    (the lakehouse timeline is unrelated to the platform timeline).
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)


@dataclass
class IngestionConfig:
    """Configuration for data ingestion from platform services."""
    # PostgreSQL
    pg_host: str = "localhost"
    pg_port: int = 5432
    pg_database: str = "insuretech"
    pg_user: str = "insuretech"
    pg_password: str = ""

    # Kafka / Event Streams
    kafka_brokers: str = "localhost:9092"
    kafka_topics: list[str] = field(default_factory=lambda: [
        "claims.submitted", "claims.adjudicated",
        "policies.created", "policies.renewed", "policies.cancelled",
        "fraud.alerts", "kyc.completed", "payments.processed",
    ])

    # REST endpoints
    api_base_url: str = "http://localhost:5000"

    # Lakehouse
    lakehouse_dir: str = "lakehouse_store"

    # Ingestion
    batch_size: int = 10000
    watermark_dir: str = "continuous_training/watermarks"


@dataclass
class IngestionResult:
    """Result of a data ingestion run."""
    source: str
    model_target: str
    n_rows: int
    n_new_rows: int
    columns: list[str]
    timestamp: float
    watermark: str
    # 2026-11-29 (W1-S): honest provenance fields. `synthetic` is True when the
    # rows came from the lakehouse/synthetic fallback rather than the live
    # platform database; `fallback_reason` carries the original PostgreSQL
    # failure so a silent source swap is impossible.
    synthetic: bool = False
    fallback_reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "source": self.source,
            "model_target": self.model_target,
            "n_rows": self.n_rows,
            "n_new_rows": self.n_new_rows,
            "columns": self.columns,
            "timestamp": self.timestamp,
            "watermark": self.watermark,
            "synthetic": self.synthetic,
            "fallback_reason": self.fallback_reason,
        }


def _to_iso_watermark(value: Any) -> str:
    """2026-11-29 (W1-S): normalize a watermark value to a real ISO-8601 UTC
    timestamp string (was: raw epoch floats via str(time.time()))."""
    if isinstance(value, pd.Timestamp):
        ts = value
        if ts.tzinfo is None:
            ts = ts.tz_localize(timezone.utc)
        return ts.isoformat()
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
    # Strings (already ISO-ish from SQL) pass through unchanged.
    return str(value)


class PlatformDataIngester:
    """Ingests data from the InsureTech platform for continuous training."""

    def __init__(self, config: IngestionConfig | None = None) -> None:
        self.config = config or IngestionConfig()
        self._watermarks: dict[str, str] = {}
        self._watermark_path = Path(self.config.watermark_dir)
        self._watermark_path.mkdir(parents=True, exist_ok=True)
        self._load_watermarks()

    def _load_watermarks(self) -> None:
        wm_file = self._watermark_path / "watermarks.json"
        if wm_file.exists():
            with open(wm_file) as f:
                self._watermarks = json.load(f)

    def _save_watermarks(self) -> None:
        with open(self._watermark_path / "watermarks.json", "w") as f:
            json.dump(self._watermarks, f, indent=2)

    # ── 2026-11-29 (W1-S): shared ingestion core ─────────────────────────────
    # The four ingest methods below were four near-identical copies whose
    # `source=` labels were hardcoded "postgresql/…" regardless of the path
    # actually taken. They now share this core so the label can never diverge
    # from reality again.
    def _read_lakehouse(self, feature_set: str) -> pd.DataFrame:
        """Read the lakehouse feature-store fallback (Delta table or parquet)."""
        lakehouse_path = Path(self.config.lakehouse_dir) / feature_set
        if not lakehouse_path.exists():
            return pd.DataFrame()
        try:
            from deltalake import DeltaTable
            dt = DeltaTable(str(lakehouse_path))
            return dt.to_pandas()
        except Exception as exc:
            # 2026-11-29 (W1-S): was `except ImportError` only — with deltalake
            # installed but the directory holding plain parquet (no
            # _delta_log), DeltaTable raised and the whole ingestion crashed.
            # Fall through to the parquet read for ANY Delta failure.
            if not isinstance(exc, ImportError):
                logger.info(
                    "lakehouse/%s is not a Delta table (%s: %s) — reading parquet directly",
                    feature_set, type(exc).__name__, exc,
                )
            parquet_files = list(lakehouse_path.glob("*.parquet"))
            if parquet_files:
                return pd.read_parquet(parquet_files[0])
            return pd.DataFrame()

    def _run_ingestion(
        self,
        *,
        wm_key: str,
        pg_table: str,
        query: str,
        wm_column: str,
        lakehouse_feature_set: str,
        output_prefix: str,
        model_target: str,
        output_dir: Path,
    ) -> IngestionResult:
        output_dir.mkdir(parents=True, exist_ok=True)
        last_wm = self._watermarks.get(wm_key, "1970-01-01T00:00:00Z")

        df: pd.DataFrame
        source: str
        synthetic: bool
        fallback_reason: str | None = None

        try:
            import psycopg2
            conn = psycopg2.connect(
                host=self.config.pg_host,
                port=self.config.pg_port,
                dbname=self.config.pg_database,
                user=self.config.pg_user,
                password=self.config.pg_password,
            )
            df = pd.read_sql(query, conn)
            conn.close()
            source = f"postgresql/{pg_table}"
            synthetic = False
        except Exception as exc:
            # 2026-11-29 (W1-S): LOUD fallback — the ingested batch is the
            # lakehouse/synthetic feature store, NOT live platform data, and
            # both the log and the result label must say so (run_1779711991
            # was silently synthetic; never again).
            fallback_reason = f"{type(exc).__name__}: {exc}"
            logger.warning(
                "CT INGESTION FALLBACK [%s]: PostgreSQL read of %s failed "
                "(%s) — falling back to lakehouse/%s, which is "
                "SYNTHETIC-GENERATED fallback content, not live platform "
                "data. The run log will be labelled accordingly.",
                wm_key, pg_table, fallback_reason, lakehouse_feature_set,
            )
            df = self._read_lakehouse(lakehouse_feature_set)
            source = f"lakehouse/{lakehouse_feature_set}"
            synthetic = True

        if len(df) > 0:
            output_path = output_dir / f"{output_prefix}_ingested_{int(time.time())}.parquet"
            df.to_parquet(output_path, index=False)

        if not synthetic and len(df) > 0:
            # 2026-11-29 (W1-S): real ISO-8601 watermark, advanced ONLY on a
            # successful live PostgreSQL read. A fallback run must NOT move
            # this cursor — it gates the next live SQL WHERE clause and the
            # synthetic timeline is unrelated to the platform one.
            new_wm = _to_iso_watermark(df.iloc[-1].get(wm_column, time.time()))
            self._watermarks[wm_key] = new_wm
            self._save_watermarks()
        else:
            new_wm = last_wm

        return IngestionResult(
            source=source,
            model_target=model_target,
            n_rows=len(df),
            n_new_rows=len(df),
            columns=list(df.columns) if len(df) > 0 else [],
            timestamp=time.time(),
            watermark=new_wm,
            synthetic=synthetic,
            fallback_reason=fallback_reason,
        )

    def ingest_claims_data(self, output_dir: Path) -> IngestionResult:
        """Ingest claims data from PostgreSQL for claims adjudication model."""
        last_wm = self._watermarks.get("claims", "1970-01-01T00:00:00Z")
        query = f"""
            SELECT
                c.id, c.claim_amount, c.policy_limit,
                c.claim_amount / NULLIF(c.policy_limit, 0) as claim_to_limit_ratio,
                c.docs_required, c.docs_submitted,
                c.docs_submitted::float / NULLIF(c.docs_required, 0) as doc_completeness,
                EXTRACT(epoch FROM (c.submitted_at - c.incident_date)) / 86400 as days_since_incident,
                EXTRACT(epoch FROM (c.submitted_at - p.start_date)) / 86400 as days_since_policy_start,
                CASE WHEN c.submitted_at < p.start_date + interval '30 days' THEN 1 ELSE 0 END as is_within_waiting_period,
                (SELECT COUNT(*) FROM claims c2 WHERE c2.customer_id = c.customer_id AND c2.id < c.id) as prior_claims_count,
                c.doc_authenticity_score,
                c.witness_available::int, c.police_report_filed::int, c.hospital_report::int,
                c.fraud_risk_score,
                c.outcome, c.payout_ratio,
                c.submitted_at
            FROM claims c
            JOIN policies p ON c.policy_id = p.id
            WHERE c.submitted_at > '{last_wm}'
            ORDER BY c.submitted_at
            LIMIT {self.config.batch_size}
        """
        return self._run_ingestion(
            wm_key="claims",
            pg_table="claims",
            query=query,
            wm_column="submitted_at",
            lakehouse_feature_set="claims_features",
            output_prefix="claims",
            model_target="claims_adjudication",
            output_dir=output_dir,
        )

    def ingest_fraud_signals(self, output_dir: Path) -> IngestionResult:
        """Ingest fraud signal data for fraud detection model retraining."""
        last_wm = self._watermarks.get("fraud", "1970-01-01T00:00:00Z")
        query = f"""
            SELECT
                fa.id, fa.policy_age_days, fa.premium_ngn,
                fa.claim_amount_ngn, fa.claim_premium_ratio,
                fa.claims_last_30d, fa.claims_last_90d, fa.claims_last_365d,
                fa.doc_ocr_confidence, fa.face_match_score, fa.liveness_score,
                fa.unique_devices_30d, fa.unique_ips_30d,
                fa.hour_of_submission, fa.same_bank_claims_count,
                fa.agent_fraud_rate,
                fa.doc_verified::int, fa.ip_country_match::int, fa.is_weekend::int,
                fa.is_fraud::int as is_fraud,
                fa.created_at
            FROM fraud_assessments fa
            WHERE fa.created_at > '{last_wm}'
            ORDER BY fa.created_at
            LIMIT {self.config.batch_size}
        """
        return self._run_ingestion(
            wm_key="fraud",
            pg_table="fraud_assessments",
            query=query,
            wm_column="created_at",
            lakehouse_feature_set="fraud_features",
            output_prefix="fraud",
            model_target="fraud_detection",
            output_dir=output_dir,
        )

    def ingest_churn_signals(self, output_dir: Path) -> IngestionResult:
        """Ingest customer engagement data for churn prediction model."""
        last_wm = self._watermarks.get("churn", "1970-01-01T00:00:00Z")
        query = f"""
            SELECT
                c.id, c.tenure_months, c.n_policies, c.total_premium_ngn,
                c.n_claims_filed, c.n_claims_approved,
                c.n_claims_approved::float / NULLIF(c.n_claims_filed, 0) as claim_approval_rate,
                c.late_payments_12m, c.missed_payments_12m,
                c.auto_renewal::int, c.app_logins_30d,
                c.support_calls_90d, c.complaints_12m, c.nps_score,
                c.last_interaction_days,
                c.has_motor::int, c.has_health::int, c.has_life::int, c.has_property::int,
                c.competitor_quote_requested::int, c.premium_increase_pct,
                c.churned::int,
                c.updated_at
            FROM customer_engagement c
            WHERE c.updated_at > '{last_wm}'
            ORDER BY c.updated_at
            LIMIT {self.config.batch_size}
        """
        return self._run_ingestion(
            wm_key="churn",
            pg_table="customer_engagement",
            query=query,
            wm_column="updated_at",
            lakehouse_feature_set="churn_features",
            output_prefix="churn",
            model_target="churn_prediction",
            output_dir=output_dir,
        )

    def ingest_transaction_data(self, output_dir: Path) -> IngestionResult:
        """Ingest transaction data for anomaly detection model."""
        last_wm = self._watermarks.get("transactions", "1970-01-01T00:00:00Z")
        query = f"""
            SELECT
                t.id, t.amount_ngn,
                EXTRACT(hour FROM t.created_at) as hour,
                EXTRACT(dow FROM t.created_at) as day_of_week,
                t.avg_txn_amount_30d, t.txn_count_24h, t.txn_count_1h,
                t.days_since_last_txn, t.amount_deviation,
                t.is_anomaly::int,
                t.created_at
            FROM transactions t
            WHERE t.created_at > '{last_wm}'
            ORDER BY t.created_at
            LIMIT {self.config.batch_size}
        """
        return self._run_ingestion(
            wm_key="transactions",
            pg_table="transactions",
            query=query,
            wm_column="created_at",
            lakehouse_feature_set="anomaly_features",
            output_prefix="txn",
            model_target="anomaly_detection",
            output_dir=output_dir,
        )

    def ingest_all(self, output_dir: Path) -> list[IngestionResult]:
        """Run all ingestion pipelines."""
        output_dir.mkdir(parents=True, exist_ok=True)
        results: list[IngestionResult] = []

        print("\n" + "=" * 60)
        print("  Platform Data Ingestion")
        print("=" * 60)

        for name, method in [
            ("claims", self.ingest_claims_data),
            ("fraud", self.ingest_fraud_signals),
            ("churn", self.ingest_churn_signals),
            ("transactions", self.ingest_transaction_data),
        ]:
            try:
                result = method(output_dir)
                results.append(result)
                print(f"  [{name}] Ingested {result.n_rows} rows from {result.source}")
                # 2026-11-29 (W1-S): loud, unmissable banner on any synthetic
                # fallback batch (was: silently labelled "postgresql/…").
                if result.synthetic:
                    print(
                        f"  [{name}] *** SYNTHETIC-FALLBACK *** rows are from "
                        f"the lakehouse feature store (synthetic-generated), "
                        f"NOT live platform data. Reason: {result.fallback_reason}"
                    )
            except Exception as e:
                print(f"  [{name}] Ingestion failed: {e}")

        return results
