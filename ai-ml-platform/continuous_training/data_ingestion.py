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

2026-11-30 (W2-C, T-W2A-2 + ml-audit §11 items 4/5): REAL-SCHEMA SQL +
ENV CONFIG.
  - IngestionConfig.from_env() wires the ingester to the platform database
    via PG_HOST/PG_PORT/PG_USER/PG_PASSWORD/PG_DATABASE (libpq-style
    PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE honoured as fallbacks — the
    convention used by the repo's other python services, e.g.
    data-lakehouse/app/main.py — and DATABASE_URL parsed as a last resort).
    Defaults stay localhost for dev; docker-compose passes the real values
    to the ai-ml-ct container.
  - All four ingestion queries were REWRITTEN against the real drizzle
    schema (drizzle/schema.ts). The previous queries referenced columns
    that have never existed (claims.claim_amount, claims.submitted_at,
    transactions.amount_ngn, a `customer_engagement` table, a
    `fraud_assessments` table), so every live read failed and every batch
    was silently synthetic. Per-source mapping decisions are documented in
    a dated comment above each query; columns with NO real platform source
    are OMITTED from the SELECT (never fabricated), and the training
    pipeline's honest `available features` gate decides whether retraining
    can proceed on the derivable subset.
"""

from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)


def _first_env(*names: str) -> str | None:
    """Return the first non-empty environment value among `names`."""
    for name in names:
        value = os.environ.get(name)
        if value:
            return value
    return None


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

    @classmethod
    def from_env(cls, **overrides: Any) -> "IngestionConfig":
        """Build a config wired to the platform database from the environment.

        2026-11-30 (W2-C, T-W2A-2): precedence, highest first —
          1. explicit keyword overrides (callers like PipelineConfig);
          2. PG_HOST / PG_PORT / PG_USER / PG_PASSWORD / PG_DATABASE
             (the names the ai-ml-ct compose entry sets);
          3. libpq-style PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE
             (repo python-service convention, e.g. data-lakehouse);
          4. DATABASE_URL (parsed; credentials only, never logged);
          5. localhost dev defaults (unchanged from the dataclass).
        """
        cfg = cls()

        dsn = _first_env("DATABASE_URL")
        if dsn:
            try:
                parsed = urlparse(dsn)
                if parsed.hostname:
                    cfg.pg_host = parsed.hostname
                if parsed.port:
                    cfg.pg_port = int(parsed.port)
                if parsed.path and len(parsed.path) > 1:
                    cfg.pg_database = parsed.path.lstrip("/").split("/")[0]
                if parsed.username:
                    cfg.pg_user = parsed.username
                if parsed.password:
                    cfg.pg_password = parsed.password
            except Exception as exc:
                logger.warning("DATABASE_URL could not be parsed (%s) — ignoring", exc)

        host = _first_env("PGHOST", "PG_HOST")
        if host:
            cfg.pg_host = host
        port = _first_env("PGPORT", "PG_PORT")
        if port:
            cfg.pg_port = int(port)
        database = _first_env("PGDATABASE", "PG_DATABASE")
        if database:
            cfg.pg_database = database
        user = _first_env("PGUSER", "PG_USER")
        if user:
            cfg.pg_user = user
        password = _first_env("PGPASSWORD", "PG_PASSWORD")
        if password:
            cfg.pg_password = password

        # docker-compose sets PG_HOST/PG_PORT/PG_USER/PG_PASSWORD/PG_DATABASE;
        # those must WIN over the libpq fallbacks when both are present.
        if _first_env("PG_HOST"):
            cfg.pg_host = os.environ["PG_HOST"]
        if _first_env("PG_PORT"):
            cfg.pg_port = int(os.environ["PG_PORT"])
        if _first_env("PG_DATABASE"):
            cfg.pg_database = os.environ["PG_DATABASE"]
        if _first_env("PG_USER"):
            cfg.pg_user = os.environ["PG_USER"]
        if _first_env("PG_PASSWORD"):
            cfg.pg_password = os.environ["PG_PASSWORD"]

        if overrides:
            cfg = replace(cfg, **overrides)
        return cfg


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
    # 2026-11-30 (W2-C): legacy pre-W1-S watermark files stored RAW EPOCH
    # STRINGS (e.g. the checked-in watermarks.json "1779711991.73…") —
    # interpolating one into the SQL WHERE clause fails with
    # `invalid input syntax for type timestamp`, which previously made every
    # live read error out. Parse numeric strings as epochs; leave real ISO
    # strings untouched.
    if isinstance(value, str):
        try:
            return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
        except ValueError:
            return value
    return str(value)


class PlatformDataIngester:
    """Ingests data from the InsureTech platform for continuous training."""

    def __init__(self, config: IngestionConfig | None = None) -> None:
        self.config = config or IngestionConfig.from_env()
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
        """Ingest claims data from PostgreSQL for claims adjudication model.

        2026-11-30 (W2-C): REWRITTEN against the real schema — the previous
        query referenced columns that have never existed
        (claims.claim_amount / policy_limit / docs_required / docs_submitted /
        submitted_at / customer_id / outcome / payout_ratio /
        doc_authenticity_score / witness_available / police_report_filed /
        hospital_report / fraud_risk_score; real definitions at
        drizzle/schema.ts:4921 claims, :4847 policies, :4809
        insurance_products, :4968 claim_documents). Real mappings:
          claim_amount_ngn        ← claims."claimedAmount"
          policy_limit_ngn        ← policies."sumInsured"
          days_since_incident     ← "reportedDate" − "incidentDate"
          days_since_policy_start ← "reportedDate" − policies."startDate"
          is_within_waiting_period← reportedDate < startDate +
                                    insurance_products."waitingPeriodDays"
          prior_claims_count / prior_claims_approved_pct / prior_fraud_flags
                                  ← per-claimant history over claims rows
          n_docs_submitted        ← COUNT(claim_documents) for the claim
          fraud_risk_score        ← claims."fraudScore" (nullable — NULL when
                                    no score has been computed; NOT imputed)
          outcome                 ← terminal claims.status mapped to the
                                    model's {approved, partially_approved,
                                    denied} label set; non-terminal rows map
                                    to NULL (never guessed)
          payout_ratio            ← "paidAmount" / "claimedAmount"
          watermark               ← claims."reportedDate"
        OMITTED (no real platform source — previously silently fabricated by
        the synthetic fallback): n_docs_required, doc_completeness,
        doc_authenticity_score, witness_available, police_report_filed,
        hospital_report. 11 of the model's 17 contract features remain, all
        real (>= the pipeline's 50% honest-availability gate).
        """
        last_wm = _to_iso_watermark(self._watermarks.get("claims", "1970-01-01T00:00:00Z"))
        query = f"""
            SELECT
                c.id,
                c."claimedAmount"::float AS claim_amount_ngn,
                p."sumInsured"::float AS policy_limit_ngn,
                c."claimedAmount"::float / NULLIF(p."sumInsured"::float, 0) AS claim_to_limit_ratio,
                EXTRACT(epoch FROM (c."reportedDate" - c."incidentDate")) / 86400 AS days_since_incident,
                EXTRACT(epoch FROM (c."reportedDate" - p."startDate")) / 86400 AS days_since_policy_start,
                CASE WHEN p."startDate" IS NOT NULL
                          AND c."reportedDate" < p."startDate"
                            + make_interval(days => COALESCE(ip."waitingPeriodDays", 0))
                     THEN 1 ELSE 0 END AS is_within_waiting_period,
                (SELECT COUNT(*) FROM claims c2
                  WHERE c2."claimantId" = c."claimantId" AND c2.id < c.id) AS prior_claims_count,
                (SELECT COUNT(*) FROM claims c2
                  WHERE c2."claimantId" = c."claimantId" AND c2.id < c.id
                    AND c2.status IN ('approved','partially_approved','paid','closed'))::float
                  / NULLIF((SELECT COUNT(*) FROM claims c3
                             WHERE c3."claimantId" = c."claimantId" AND c3.id < c.id), 0)
                  AS prior_claims_approved_pct,
                (SELECT COUNT(*) FROM claims c2
                  WHERE c2."claimantId" = c."claimantId" AND c2.id < c.id
                    AND c2."isFraudSuspected") AS prior_fraud_flags,
                (SELECT COUNT(*) FROM claim_documents cd
                  WHERE cd."claimId" = c.id) AS n_docs_submitted,
                c."fraudScore"::float AS fraud_risk_score,
                CASE c.status
                    WHEN 'approved' THEN 'approved'
                    WHEN 'paid' THEN 'approved'
                    WHEN 'closed' THEN 'approved'
                    WHEN 'partially_approved' THEN 'partially_approved'
                    WHEN 'rejected' THEN 'denied'
                    ELSE NULL END AS outcome,
                c."paidAmount"::float / NULLIF(c."claimedAmount"::float, 0) AS payout_ratio,
                c."reportedDate" AS submitted_at
            FROM claims c
            JOIN policies p ON c."policyId" = p.id
            LEFT JOIN insurance_products ip ON p."productId" = ip.id
            WHERE c."reportedDate" > '{last_wm}'
            ORDER BY c."reportedDate"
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
        """Ingest fraud signal data for fraud detection model retraining.

        2026-11-30 (W2-C): the `fraud_assessments` table now EXISTS —
        created by drizzle/0098_fraud_assessments.sql and written by the
        real claim risk-scoring path (server/routers/mlScoringService.ts
        scoreClaim, scorer server/lib/claimRiskScorer.ts). The previous
        query selected 18 feature columns from a table that did not exist.
        Training features are derived honestly by joining the assessment to
        the scored claim and its policy:
          policy_age_days       ← claims."reportedDate" − policies."startDate"
          premium_ngn           ← policies."annualPremium"
          claim_amount_ngn      ← claims."claimedAmount"
          claim_premium_ratio   ← claimedAmount / annualPremium
          claims_last_30d/90d/365d
                                ← per-customer claims history windows
          hour_of_submission    ← EXTRACT(hour FROM claims."reportedDate")
          is_weekend            ← EXTRACT(dow …) IN (0, 6)
          agent_fraud_rate      ← share of isFraudSuspected claims on the
                                  policy's agent's book (real ratio; NULL
                                  when the agent has no scored history —
                                  never imputed)
          doc_verified          ← any verified claim_documents row
          is_fraud (label)      ← claims."isFraudSuspected" — the platform's
                                  real fraud flag (0/1), NOT the heuristic
                                  score (a score is not a label)
        OMITTED (no real platform source): doc_ocr_confidence,
        face_match_score, liveness_score, unique_devices_30d,
        unique_ips_30d, ip_country_match, same_bank_claims_count and the
        four *_enc categorical encodings (their raw categoricals are not
        captured by the scoring flow). 11 of 22 contract features + the
        real label remain (>= the pipeline's 50% gate). The assessment
        score/risk_band/model_version/feature snapshot ride along as
        provenance columns (excluded from the model contract).
        """
        last_wm = _to_iso_watermark(self._watermarks.get("fraud", "1970-01-01T00:00:00Z"))
        query = f"""
            SELECT
                fa.id,
                EXTRACT(epoch FROM (c."reportedDate" - p."startDate")) / 86400 AS policy_age_days,
                p."annualPremium"::float AS premium_ngn,
                c."claimedAmount"::float AS claim_amount_ngn,
                c."claimedAmount"::float / NULLIF(p."annualPremium"::float, 0) AS claim_premium_ratio,
                (SELECT COUNT(*) FROM claims c2
                  JOIN policies p2 ON c2."policyId" = p2.id
                  WHERE p2."customerId" = p."customerId" AND c2.id <> c.id
                    AND c2."reportedDate" > c."reportedDate" - interval '30 days') AS claims_last_30d,
                (SELECT COUNT(*) FROM claims c2
                  JOIN policies p2 ON c2."policyId" = p2.id
                  WHERE p2."customerId" = p."customerId" AND c2.id <> c.id
                    AND c2."reportedDate" > c."reportedDate" - interval '90 days') AS claims_last_90d,
                (SELECT COUNT(*) FROM claims c2
                  JOIN policies p2 ON c2."policyId" = p2.id
                  WHERE p2."customerId" = p."customerId" AND c2.id <> c.id
                    AND c2."reportedDate" > c."reportedDate" - interval '365 days') AS claims_last_365d,
                EXTRACT(hour FROM c."reportedDate") AS hour_of_submission,
                CASE WHEN EXTRACT(dow FROM c."reportedDate") IN (0, 6) THEN 1 ELSE 0 END AS is_weekend,
                (SELECT COUNT(*) FROM claims c3
                  JOIN policies p3 ON c3."policyId" = p3.id
                  WHERE p3."agentId" = p."agentId" AND c3."isFraudSuspected")::float
                  / NULLIF((SELECT COUNT(*) FROM claims c4
                             JOIN policies p4 ON c4."policyId" = p4.id
                             WHERE p4."agentId" = p."agentId"), 0)
                  AS agent_fraud_rate,
                CASE WHEN EXISTS (SELECT 1 FROM claim_documents cd
                                   WHERE cd."claimId" = c.id AND cd."isVerified")
                     THEN 1 ELSE 0 END AS doc_verified,
                c."isFraudSuspected"::int AS is_fraud,
                fa.score::float AS assessment_score,
                fa.risk_band,
                fa.model_version,
                fa.created_at
            FROM fraud_assessments fa
            JOIN claims c ON fa.claim_id = c.id
            JOIN policies p ON c."policyId" = p.id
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
        """Ingest customer engagement data for churn prediction model.

        2026-11-30 (W2-C): HONEST MAPPING instead of the nonexistent
        `customer_engagement` table. Per the W2-C dispatch, an honest
        mapping to existing tables was attempted FIRST and one exists —
        every churn feature is derivable from real platform tables
        (policies / claims / premium_payments / policy_renewals /
        ux_events / customer_feedback_nps / policy_quotes), so NO new table
        and NO fabricated engagement rows were created:
          tenure_months        ← months since the customer's earliest
                                 policies."startDate"/"createdAt"
          n_policies           ← COUNT(policies)
          total_premium_ngn    ← SUM(policies."annualPremium")
          n_claims_filed       ← claims on the customer's policies
          n_claims_approved    ← claims with status approved/partially/paid/closed
          claim_approval_rate  ← approved / filed (NULL when none filed)
          late_payments_12m    ← premium_payments paid after "dueDate", 12m
          missed_payments_12m  ← premium_payments still 'pending'/'failed'
                                 past "dueDate", 12m
          auto_renewal         ← any policy_renewals."isAutoRenewal"
          app_logins_30d       ← COUNT(DISTINCT ux_events."sessionId"), 30d.
                                 ux_events records app SESSIONS, not login
                                 events (server/routers/memberUxEvents.ts
                                 vocabulary has no login kind) — this is the
                                 real app-engagement signal the platform
                                 collects; semantics documented, not
                                 fabricated.
          support_calls_90d / complaints_12m
                               ← COUNT(ux_events) with flow 'support' /
                                 'complaint' in the window. The event
                                 vocabulary (memberUxEvents.ts) does not yet
                                 emit these flows, so these are honest real
                                 COUNTs that are 0 until the product starts
                                 emitting them — never constants.
          nps_score            ← latest customer_feedback_nps.score
          last_interaction_days← days since the customer's latest ux_events
                                 row (NULL when the customer has none)
          has_motor/health/life/property
                               ← policies."coverageType" presence
          competitor_quote_requested
                               ← any policy_quotes row in the last 12m whose
                                 product was never bound into a policy by
                                 this customer (quote-shopping without
                                 purchase — the real 'shopping around'
                                 signal the schema carries; there is no
                                 competitor flag)
          premium_increase_pct ← latest completed policy_renewals premium
                                 vs the renewed policy's annualPremium
          churned (label)      ← 1 when the customer HAS held a policy and
                                 EVERY policy is terminal
                                 (cancelled/lapsed/expired) with no active
                                 remainder — a real derivation from
                                 policies.status, not a stored guess
          watermark            ← GREATEST of the contributing timelines,
                                 exposed as updated_at
        """
        last_wm = _to_iso_watermark(self._watermarks.get("churn", "1970-01-01T00:00:00Z"))
        query = f"""
            WITH pol AS (
                SELECT
                    p."customerId",
                    COUNT(*) AS n_policies,
                    SUM(p."annualPremium"::float) AS total_premium_ngn,
                    MIN(COALESCE(p."startDate", p."createdAt")) AS first_start,
                    BOOL_OR(p."coverageType" = 'motor') AS has_motor,
                    BOOL_OR(p."coverageType" = 'health') AS has_health,
                    BOOL_OR(p."coverageType" = 'life') AS has_life,
                    BOOL_OR(p."coverageType" = 'property') AS has_property,
                    BOOL_OR(p.status IN ('active','bound','endorsed','renewed','suspended')
                            AND (p."endDate" IS NULL OR p."endDate" > now())) AS has_active,
                    MAX(p."updatedAt") AS pol_updated
                FROM policies p
                GROUP BY p."customerId"
            ),
            cl AS (
                SELECT
                    p."customerId",
                    COUNT(*) AS n_claims_filed,
                    COUNT(*) FILTER (WHERE c.status IN
                        ('approved','partially_approved','paid','closed')) AS n_claims_approved
                FROM claims c
                JOIN policies p ON c."policyId" = p.id
                GROUP BY p."customerId"
            ),
            pay AS (
                SELECT
                    p."customerId",
                    COUNT(*) FILTER (WHERE pp."paymentDate" > pp."dueDate"
                        AND pp."paymentDate" > now() - interval '12 months') AS late_payments_12m,
                    COUNT(*) FILTER (WHERE pp.status IN ('pending','failed')
                        AND pp."dueDate" < now()
                        AND pp."dueDate" > now() - interval '12 months') AS missed_payments_12m
                FROM premium_payments pp
                JOIN policies p ON pp."policyId" = p.id
                GROUP BY p."customerId"
            ),
            ren AS (
                SELECT DISTINCT ON (p."customerId")
                    p."customerId",
                    pr."isAutoRenewal" AS auto_renewal,
                    (pr."renewalPremium"::float - p."annualPremium"::float)
                        / NULLIF(p."annualPremium"::float, 0) * 100 AS premium_increase_pct
                FROM policy_renewals pr
                JOIN policies p ON pr."originalPolicyId" = p.id
                WHERE pr.status = 'completed'
                ORDER BY p."customerId", pr."completedAt" DESC NULLS LAST, pr.id DESC
            ),
            auto_ren AS (
                SELECT p."customerId", BOOL_OR(pr."isAutoRenewal") AS auto_renewal
                FROM policy_renewals pr
                JOIN policies p ON pr."originalPolicyId" = p.id
                GROUP BY p."customerId"
            ),
            ux AS (
                SELECT
                    u."customerId",
                    COUNT(DISTINCT u."sessionId") FILTER
                        (WHERE u."createdAt" > now() - interval '30 days') AS app_logins_30d,
                    COUNT(*) FILTER (WHERE u.flow = 'support'
                        AND u."createdAt" > now() - interval '90 days') AS support_calls_90d,
                    COUNT(*) FILTER (WHERE u.flow = 'complaint'
                        AND u."createdAt" > now() - interval '12 months') AS complaints_12m,
                    MAX(u."createdAt") AS last_event_at
                FROM ux_events u
                GROUP BY u."customerId"
            ),
            nps AS (
                SELECT DISTINCT ON (n."customerId")
                    n."customerId", n.score AS nps_score
                FROM customer_feedback_nps n
                ORDER BY n."customerId", n."createdAt" DESC
            ),
            shop AS (
                SELECT q."customerId",
                       BOOL_OR(q."createdAt" > now() - interval '12 months'
                               AND NOT EXISTS (
                                   SELECT 1 FROM policies px
                                   WHERE px."customerId" = q."customerId"
                                     AND px."productId" = q."productId"))
                       AS competitor_quote_requested
                FROM policy_quotes q
                GROUP BY q."customerId"
            )
            SELECT
                pol."customerId" AS id,
                EXTRACT(epoch FROM (now() - pol.first_start)) / (86400 * 30.44) AS tenure_months,
                pol.n_policies,
                pol.total_premium_ngn,
                COALESCE(cl.n_claims_filed, 0) AS n_claims_filed,
                COALESCE(cl.n_claims_approved, 0) AS n_claims_approved,
                cl.n_claims_approved::float / NULLIF(cl.n_claims_filed, 0) AS claim_approval_rate,
                COALESCE(pay.late_payments_12m, 0) AS late_payments_12m,
                COALESCE(pay.missed_payments_12m, 0) AS missed_payments_12m,
                COALESCE(auto_ren.auto_renewal, false)::int AS auto_renewal,
                COALESCE(ux.app_logins_30d, 0) AS app_logins_30d,
                COALESCE(ux.support_calls_90d, 0) AS support_calls_90d,
                COALESCE(ux.complaints_12m, 0) AS complaints_12m,
                nps.nps_score::float AS nps_score,
                EXTRACT(epoch FROM (now() - ux.last_event_at)) / 86400 AS last_interaction_days,
                pol.has_motor::int, pol.has_health::int, pol.has_life::int, pol.has_property::int,
                COALESCE(shop.competitor_quote_requested, false)::int AS competitor_quote_requested,
                ren.premium_increase_pct,
                CASE WHEN pol.has_active THEN 0 ELSE 1 END AS churned,
                GREATEST(pol.pol_updated,
                         COALESCE(ux.last_event_at, pol.pol_updated)) AS updated_at
            FROM pol
            LEFT JOIN cl ON cl."customerId" = pol."customerId"
            LEFT JOIN pay ON pay."customerId" = pol."customerId"
            LEFT JOIN ren ON ren."customerId" = pol."customerId"
            LEFT JOIN auto_ren ON auto_ren."customerId" = pol."customerId"
            LEFT JOIN ux ON ux."customerId" = pol."customerId"
            LEFT JOIN nps ON nps."customerId" = pol."customerId"
            LEFT JOIN shop ON shop."customerId" = pol."customerId"
            WHERE GREATEST(pol.pol_updated,
                           COALESCE(ux.last_event_at, pol.pol_updated)) > '{last_wm}'
            ORDER BY updated_at
            LIMIT {self.config.batch_size}
        """
        return self._run_ingestion(
            wm_key="churn",
            pg_table="policies+claims+premium_payments+policy_renewals+ux_events",
            query=query,
            wm_column="updated_at",
            lakehouse_feature_set="churn_features",
            output_prefix="churn",
            model_target="churn_prediction",
            output_dir=output_dir,
        )

    def ingest_transaction_data(self, output_dir: Path) -> IngestionResult:
        """Ingest transaction data for anomaly detection model.

        2026-11-30 (W2-C): mapped to the REAL premium-payment table. The
        repo's `transactions` table (drizzle/schema.ts:379) is the agent
        float ledger — not policyholder payments — and has none of the
        queried columns; the platform's premium-payment table is
        `premium_payments` (drizzle/schema.ts:5246). All eight autoencoder
        features are computed from real rows with window functions:
          amount_ngn          ← premium_payments."amount"
          hour / day_of_week  ← "paymentDate"
          avg_txn_amount_30d  ← the policy's mean payment over the prior 30d
          txn_count_24h / 1h  ← per-policy payment counts in the trailing
                                windows before this payment
          days_since_last_txn ← days since the policy's previous payment
          amount_deviation    ← (amount − avg_30d) / NULLIF(avg_30d, 0)
        OMITTED: the old query's `is_anomaly` label — the platform has no
        real anomaly label store and fabricating one would poison the
        autoencoder (the pipeline honestly trains on all rows when the
        column is absent; see pipeline.py's `if "is_anomaly" in df.columns`
        guard).
        """
        last_wm = _to_iso_watermark(self._watermarks.get("transactions", "1970-01-01T00:00:00Z"))
        query = f"""
            WITH base AS (
                SELECT
                    t.id,
                    t."policyId",
                    t.amount::float AS amount_ngn,
                    t."paymentDate" AS created_at,
                    AVG(t.amount::float) OVER (
                        PARTITION BY t."policyId"
                        ORDER BY t."paymentDate"
                        RANGE BETWEEN interval '30 days' PRECEDING
                              AND interval '1 microsecond' PRECEDING
                    ) AS avg_txn_amount_30d,
                    COUNT(*) OVER (
                        PARTITION BY t."policyId"
                        ORDER BY t."paymentDate"
                        RANGE BETWEEN interval '24 hours' PRECEDING
                              AND interval '1 microsecond' PRECEDING
                    ) AS txn_count_24h,
                    COUNT(*) OVER (
                        PARTITION BY t."policyId"
                        ORDER BY t."paymentDate"
                        RANGE BETWEEN interval '1 hour' PRECEDING
                              AND interval '1 microsecond' PRECEDING
                    ) AS txn_count_1h,
                    EXTRACT(epoch FROM (t."paymentDate" - LAG(t."paymentDate") OVER (
                        PARTITION BY t."policyId" ORDER BY t."paymentDate"
                    ))) / 86400 AS days_since_last_txn
                FROM premium_payments t
                WHERE t."paymentDate" > '{last_wm}'
            )
            SELECT
                id,
                amount_ngn,
                EXTRACT(hour FROM created_at) AS hour,
                EXTRACT(dow FROM created_at) AS day_of_week,
                avg_txn_amount_30d,
                txn_count_24h,
                txn_count_1h,
                days_since_last_txn,
                (amount_ngn - avg_txn_amount_30d) / NULLIF(avg_txn_amount_30d, 0) AS amount_deviation,
                created_at
            FROM base
            ORDER BY created_at
            LIMIT {self.config.batch_size}
        """
        return self._run_ingestion(
            wm_key="transactions",
            pg_table="premium_payments",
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
