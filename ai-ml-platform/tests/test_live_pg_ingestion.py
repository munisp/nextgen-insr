"""Live-PostgreSQL ingestion integration tests (2026-11-30, W2-C).

Runs the REAL production ingestion code (continuous_training/data_ingestion.py)
against a REAL PostgreSQL 16 server (the `pgserver` pip package — bundled
PostgreSQL binaries, no mocks, no pglite): the schema is created by applying
the checked-in migration drizzle/0098_fraud_assessments.sql VERBATIM FROM
DISK (plus hand-transcribed DDL for the pre-existing platform tables, in the
documented transcription convention of drizzle/0095_loyalty_transactions.sql),
fixture rows are inserted by the test, and every one of the four ingestion
queries is executed for real.

Legs:
  1. migration 0098 apply → fraud_assessments exists (information_schema)
  2. idempotent double-apply (IF NOT EXISTS)
  3. documented rollback (DROP TABLE) → absent; clean re-apply
  4. claims ingestion — real derived columns, no fabrication
  5. fraud ingestion — fraud_assessments JOIN claims/policies derivations
  6. churn ingestion — honest per-customer aggregation over 7 real tables
  7. transactions ingestion — premium_payments window features
  8. watermarks advance with real ISO-8601 values, source labels honest

Skip policy: requires the `pgserver` package (pip install pgserver). The
test SKIPS LOUDLY with an explicit reason when it is not installed — it
never falls back to a fake database.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

# pgserver computes its process-lock path (platformdirs.user_runtime_path)
# at MODULE IMPORT time; the sandbox's XDG_RUNTIME_DIR (/run/user/…) is not
# writable, so a tmp runtime dir must be in place BEFORE pgserver is
# imported.
os.environ["XDG_RUNTIME_DIR"] = "/tmp/w2c-xdg-pytest"
Path(os.environ["XDG_RUNTIME_DIR"]).mkdir(parents=True, exist_ok=True)

pgserver = pytest.importorskip(
    "pgserver",
    reason="live-PG ingestion tests require the pgserver package (real "
           "bundled PostgreSQL binaries); install it to run this suite",
)
psycopg2 = pytest.importorskip("psycopg2")

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = PLATFORM_ROOT.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from continuous_training.data_ingestion import (  # noqa: E402
    IngestionConfig,
    PlatformDataIngester,
)

MIGRATION_0098 = REPO_ROOT / "drizzle" / "0098_fraud_assessments.sql"

# ── Prerequisite-table DDL ────────────────────────────────────────────────────
# Hand-transcribed from the drizzle pgTable definitions (drizzle/schema.ts —
# claims :4921, policies :4847, insurance_products :4809, claim_documents
# :4968, premium_payments :5246, policy_renewals :5061, ux_events :6621,
# customer_feedback_nps :2809; policy_quotes in schema.additions.ts :481) in
# the documented transcription convention of drizzle/0095. Only the columns
# the ingestion queries touch are transcribed; enums become varchar (the
# queries filter on the enum's string values, which is all they need).
PREREQ_DDL = """
CREATE TABLE insurance_products (
  id serial PRIMARY KEY,
  "productCode" varchar(32) NOT NULL UNIQUE,
  name varchar(256) NOT NULL,
  "coverageType" varchar(32) NOT NULL,
  "waitingPeriodDays" integer DEFAULT 0
);
CREATE TABLE policies (
  id serial PRIMARY KEY,
  "policyNumber" varchar(64) NOT NULL UNIQUE,
  "productId" integer NOT NULL,
  "customerId" integer NOT NULL,
  "agentId" integer,
  status varchar(32) DEFAULT 'draft' NOT NULL,
  "coverageType" varchar(32) NOT NULL,
  "sumInsured" numeric(18,2) NOT NULL,
  "annualPremium" numeric(18,2) NOT NULL,
  "startDate" timestamp,
  "endDate" timestamp,
  "renewalDate" timestamp,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE claims (
  id serial PRIMARY KEY,
  "claimNumber" varchar(64) NOT NULL UNIQUE,
  "policyId" integer NOT NULL,
  "claimantId" integer NOT NULL,
  status varchar(32) DEFAULT 'submitted' NOT NULL,
  "claimType" varchar(64) NOT NULL,
  "incidentDate" timestamp NOT NULL,
  "reportedDate" timestamp DEFAULT now() NOT NULL,
  "claimedAmount" numeric(18,2) NOT NULL,
  "approvedAmount" numeric(18,2),
  "paidAmount" numeric(18,2),
  "isFraudSuspected" boolean DEFAULT false,
  "fraudScore" numeric(5,4),
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE claim_documents (
  id serial PRIMARY KEY,
  "claimId" integer NOT NULL,
  "documentType" varchar(64) NOT NULL,
  "isVerified" boolean DEFAULT false NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE premium_payments (
  id serial PRIMARY KEY,
  "policyId" integer NOT NULL,
  "paymentReference" varchar(128) NOT NULL UNIQUE,
  amount numeric(18,2) NOT NULL,
  "paymentDate" timestamp DEFAULT now() NOT NULL,
  "dueDate" timestamp,
  status varchar(32) DEFAULT 'pending' NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE policy_renewals (
  id serial PRIMARY KEY,
  "originalPolicyId" integer NOT NULL,
  "renewedPolicyId" integer,
  "renewalDueDate" timestamp NOT NULL,
  "renewalPremium" numeric(18,2),
  "isAutoRenewal" boolean DEFAULT false,
  status varchar(32) DEFAULT 'pending' NOT NULL,
  "completedAt" timestamp,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE ux_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "customerId" integer NOT NULL,
  "sessionId" text NOT NULL,
  flow text NOT NULL,
  event text NOT NULL,
  "clientEventId" uuid NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE customer_feedback_nps (
  id serial PRIMARY KEY,
  "customerId" integer,
  score integer NOT NULL,
  channel varchar(64) DEFAULT 'web' NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE policy_quotes (
  id serial PRIMARY KEY,
  "customerId" integer,
  "productId" integer,
  status varchar(32) DEFAULT 'pending' NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
"""

FIXTURE_ROWS = """
INSERT INTO insurance_products (id, "productCode", name, "coverageType", "waitingPeriodDays") VALUES
  (1, 'MTR-1', 'Motor Comprehensive', 'motor', 30),
  (2, 'HLT-1', 'Family Health', 'health', 0);
-- customer 1: active motor policy with claims; customer 2: lapsed health
-- policy (churned); customer 3: active health, no claims.
INSERT INTO policies (id, "policyNumber", "productId", "customerId", "agentId", status, "coverageType", "sumInsured", "annualPremium", "startDate", "endDate", "updatedAt") VALUES
  (1, 'POL-1', 1, 1, 10, 'active', 'motor', 5000000, 250000, now() - interval '400 days', now() + interval '300 days', now() - interval '2 days'),
  (2, 'POL-2', 2, 2, 10, 'lapsed', 'health', 2000000, 120000, now() - interval '800 days', now() - interval '100 days', now() - interval '90 days'),
  (3, 'POL-3', 2, 3, 11, 'active', 'health', 3000000, 180000, now() - interval '200 days', now() + interval '165 days', now() - interval '5 days');
INSERT INTO claims (id, "claimNumber", "policyId", "claimantId", status, "claimType", "incidentDate", "reportedDate", "claimedAmount", "approvedAmount", "paidAmount", "isFraudSuspected", "fraudScore") VALUES
  (1, 'CLM-1', 1, 1, 'paid', 'motor_accident', now() - interval '320 days', now() - interval '310 days', 800000, 700000, 700000, false, 0.12),
  (2, 'CLM-2', 1, 1, 'approved', 'motor_theft', now() - interval '120 days', now() - interval '110 days', 1500000, 1200000, NULL, false, 0.31),
  (3, 'CLM-3', 1, 1, 'submitted', 'motor_accident', now() - interval '20 days', now() - interval '10 days', 2200000, NULL, NULL, true, 0.83),
  (4, 'CLM-4', 2, 2, 'rejected', 'outpatient', now() - interval '500 days', now() - interval '490 days', 90000, NULL, NULL, true, 0.91);
INSERT INTO claim_documents ("claimId", "documentType", "isVerified") VALUES
  (1, 'police_report', true), (1, 'invoice', true), (3, 'photo', false);
INSERT INTO premium_payments ("policyId", "paymentReference", amount, "paymentDate", "dueDate", status) VALUES
  (1, 'PP-1', 250000, now() - interval '350 days', now() - interval '355 days', 'paid'),
  (1, 'PP-2', 125000, now() - interval '40 days', now() - interval '45 days', 'paid'),   -- late by 5d
  (1, 'PP-3', 125000, now() - interval '3 days', now() - interval '6 days', 'paid'),     -- late by 3d
  (2, 'PP-4', 120000, now() - interval '700 days', now() - interval '700 days', 'paid'),
  (2, 'PP-5', 120000, now() - interval '200 days', now() - interval '150 days', 'pending'), -- missed
  (3, 'PP-6', 180000, now() - interval '180 days', now() - interval '180 days', 'paid'),
  (3, 'PP-7', 180000, now() - interval '30 days', now() - interval '30 days', 'paid');
INSERT INTO policy_renewals ("originalPolicyId", "renewedPolicyId", "renewalDueDate", "renewalPremium", "isAutoRenewal", status, "completedAt") VALUES
  (1, NULL, now() - interval '30 days', 265000, true, 'completed', now() - interval '32 days');
INSERT INTO ux_events ("customerId", "sessionId", flow, event, "clientEventId", "createdAt") VALUES
  (1, 'sess-1a', 'claim_file', 'form_started', gen_random_uuid(), now() - interval '2 days'),
  (1, 'sess-1b', 'claim_file', 'completed', gen_random_uuid(), now() - interval '1 days'),
  (1, 'sess-1b', 'payment', 'completed', gen_random_uuid(), now() - interval '1 days'),
  (3, 'sess-3a', 'kyc_submit', 'completed', gen_random_uuid(), now() - interval '10 days');
INSERT INTO customer_feedback_nps ("customerId", score, "createdAt") VALUES
  (1, 9, now() - interval '60 days'), (1, 8, now() - interval '10 days'), (2, 3, now() - interval '200 days');
INSERT INTO policy_quotes ("customerId", "productId", status, "createdAt") VALUES
  (1, 2, 'expired', now() - interval '40 days');  -- shopped health, never bound
-- Real fraud-assessment rows in the exact shape the scoreClaim write path
-- persists (score/risk_band/model_version/features snapshot).
INSERT INTO fraud_assessments (claim_id, policy_id, score, risk_band, model_version, features) VALUES
  (3, 1, 0.61000, 'medium', 'heuristic-v1', '{"features": {"amountToPremiumRatio": {"raw": 8.8}}}'),
  (4, 2, 0.83000, 'high', 'heuristic-v1', '{"features": {"amountToPremiumRatio": {"raw": 0.75}}}');
"""


@pytest.fixture(scope="session")
def live_pg(tmp_path_factory):
    """A real PostgreSQL 16 server with the platform schema + fixtures."""
    data_dir = tmp_path_factory.mktemp("pgdata")
    srv = pgserver.get_server(str(data_dir))
    conn = psycopg2.connect(srv.get_uri())
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute(PREREQ_DDL)
    yield srv, conn
    conn.close()


class TestMigration0098:
    def test_apply_idempotent_rollback_reapply(self, live_pg):
        srv, conn = live_pg
        cur = conn.cursor()
        sql = MIGRATION_0098.read_text()

        # ABSENT-BEFOREHAND (the fixture never created it)
        cur.execute(
            "SELECT COUNT(*) FROM information_schema.tables "
            "WHERE table_schema = current_schema() AND table_name = 'fraud_assessments'"
        )
        assert cur.fetchone()[0] == 0

        # APPLY verbatim from disk
        cur.execute(sql)
        cur.execute(
            "SELECT COUNT(*) FROM information_schema.tables "
            "WHERE table_schema = current_schema() AND table_name = 'fraud_assessments'"
        )
        assert cur.fetchone()[0] == 1

        # IDEMPOTENT double-apply
        cur.execute(sql)

        # ROLLBACK (documented trailer: DROP TABLE IF EXISTS)
        cur.execute('DROP TABLE IF EXISTS "fraud_assessments"')
        cur.execute(
            "SELECT COUNT(*) FROM information_schema.tables "
            "WHERE table_schema = current_schema() AND table_name = 'fraud_assessments'"
        )
        assert cur.fetchone()[0] == 0

        # Clean re-apply + fixture rows for the ingestion legs
        cur.execute(sql)
        cur.execute(FIXTURE_ROWS)
        cur.close()


@pytest.fixture(scope="session")
def ingested(live_pg, tmp_path_factory):
    """Apply migration + fixtures (via the migration test ordering), then
    run all four ingestions once and share the results."""
    srv, conn = live_pg
    cur = conn.cursor()
    # If the migration test already ran, the table + fixtures exist; apply
    # defensively otherwise (idempotent SQL + OR REPLACE-style guards).
    cur.execute(
        "SELECT COUNT(*) FROM information_schema.tables "
        "WHERE table_schema = current_schema() AND table_name = 'fraud_assessments'"
    )
    if cur.fetchone()[0] == 0:
        cur.execute(MIGRATION_0098.read_text())
        cur.execute(FIXTURE_ROWS)
    cur.close()

    # psycopg2 unix-socket host from the live server uri
    uri = srv.get_uri()  # postgresql://postgres:@/postgres?host=<dir>
    host = uri.split("host=")[1]
    work = tmp_path_factory.mktemp("ingest")
    ingester = PlatformDataIngester(IngestionConfig(
        pg_host=host,
        pg_port=5432,
        pg_database="postgres",
        pg_user="postgres",
        pg_password="",
        lakehouse_dir=str(work / "no_lakehouse"),
        watermark_dir=str(work / "watermarks"),
    ))
    out = work / "out"
    results = {r.model_target: r for r in ingester.ingest_all(out)}
    return results, out


class TestLiveIngestion:
    def test_all_sources_real_postgresql(self, ingested):
        results, _ = ingested
        assert set(results) == {
            "claims_adjudication", "fraud_detection",
            "churn_prediction", "anomaly_detection",
        }
        for target, r in results.items():
            assert r.synthetic is False, f"{target} fell back: {r.fallback_reason}"
            assert r.source.startswith("postgresql/"), f"{target}: {r.source}"
            assert r.fallback_reason is None

    def test_claims_real_columns(self, ingested):
        results, out = ingested
        r = results["claims_adjudication"]
        assert r.n_rows == 4
        for col in ["claim_amount_ngn", "policy_limit_ngn", "claim_to_limit_ratio",
                    "days_since_incident", "days_since_policy_start",
                    "is_within_waiting_period", "prior_claims_count",
                    "prior_claims_approved_pct", "prior_fraud_flags",
                    "n_docs_submitted", "fraud_risk_score", "outcome",
                    "payout_ratio", "submitted_at"]:
            assert col in r.columns, col
        import pandas as pd
        df = pd.read_parquet(sorted(out.glob("claims_ingested_*.parquet"))[-1])
        clm1 = df[df["id"] == 1].iloc[0]
        assert clm1["claim_amount_ngn"] == 800000
        assert clm1["policy_limit_ngn"] == 5000000
        assert clm1["prior_claims_count"] == 0
        assert clm1["n_docs_submitted"] == 2
        assert clm1["outcome"] == "approved"
        assert clm1["payout_ratio"] == pytest.approx(0.875)
        clm3 = df[df["id"] == 3].iloc[0]
        assert clm3["prior_claims_count"] == 2
        assert clm3["prior_claims_approved_pct"] == pytest.approx(1.0)
        assert clm3["outcome"] is None  # non-terminal status → NULL, never guessed

    def test_fraud_real_columns(self, ingested):
        results, out = ingested
        r = results["fraud_detection"]
        assert r.n_rows == 2
        for col in ["policy_age_days", "premium_ngn", "claim_amount_ngn",
                    "claim_premium_ratio", "claims_last_30d", "claims_last_90d",
                    "claims_last_365d", "hour_of_submission", "is_weekend",
                    "agent_fraud_rate", "doc_verified", "is_fraud",
                    "assessment_score", "risk_band", "model_version", "created_at"]:
            assert col in r.columns, col
        import pandas as pd
        df = pd.read_parquet(sorted(out.glob("fraud_ingested_*.parquet"))[-1])
        fa4 = df[df["assessment_score"] == 0.83].iloc[0]
        assert fa4["is_fraud"] == 1            # real claims.isFraudSuspected label
        assert fa4["model_version"] == "heuristic-v1"
        # agent 10's book: 4 claims, 2 fraud-suspected → 0.5
        assert fa4["agent_fraud_rate"] == pytest.approx(0.5)

    def test_churn_real_columns(self, ingested):
        results, out = ingested
        r = results["churn_prediction"]
        assert r.n_rows == 3
        import pandas as pd
        df = pd.read_parquet(sorted(out.glob("churn_ingested_*.parquet"))[-1]).set_index("id")
        c1 = df.loc[1]
        assert c1["n_policies"] == 1
        assert c1["total_premium_ngn"] == 250000
        assert c1["n_claims_filed"] == 3
        assert c1["n_claims_approved"] == 2
        assert c1["has_motor"] == 1 and c1["has_health"] == 0
        assert c1["app_logins_30d"] == 2       # 2 distinct sessions, real
        assert c1["nps_score"] == 8            # latest score
        assert c1["auto_renewal"] == 1
        assert c1["churned"] == 0
        assert c1["competitor_quote_requested"] == 1  # shopped, never bound
        c2 = df.loc[2]
        assert c2["churned"] == 1              # lapsed, no active remainder
        assert c2["late_payments_12m"] == 0
        c3 = df.loc[3]
        assert c3["n_claims_filed"] == 0
        assert c3["app_logins_30d"] == 1

    def test_transactions_real_columns(self, ingested):
        results, out = ingested
        r = results["anomaly_detection"]
        assert r.n_rows == 7
        assert "is_anomaly" not in r.columns  # honestly omitted, no fake labels
        import pandas as pd
        df = pd.read_parquet(sorted(out.glob("txn_ingested_*.parquet"))[-1])
        for col in ["amount_ngn", "hour", "day_of_week", "avg_txn_amount_30d",
                    "txn_count_24h", "txn_count_1h", "days_since_last_txn",
                    "amount_deviation", "created_at"]:
            assert col in r.columns, col

    def test_watermarks_advanced_real_iso(self, ingested):
        results, _ = ingested
        for target, r in results.items():
            assert "T" in r.watermark, f"{target} watermark not ISO: {r.watermark}"
            assert not r.watermark.startswith("1970"), f"{target} watermark not advanced"
