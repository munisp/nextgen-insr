"""gold_datasets.py — 2026-12-03 (W32 P0 #2)

Model-ready Gold training sets for the continuous-improvement layer. Each
builder reads REAL Postgres rows (the authoritative store), engineers the
documented feature set, masks PII (NDPR), and writes a Delta table via the
same incremental merge as gold.py.

Datasets (design §4.2.2):
  gold_claim_outcomes    — claim + fraud score + STP route + final outcome
  gold_pricing_adequacy  — policy + premium + developed claim cost
  gold_fraud_labeled     — fraud assessments joined to confirmed-fraud labels
  gold_churn_cohorts     — policy renewal outcomes + payment history
  gold_uw_rule_hits      — appetite decisions joined to policy/claim outcomes

PII masking: no names/phones/emails/addresses are ever selected; claimant
identity is reduced to a salted HMAC pseudonym (stable for joining, useless
for re-identification without the server-side salt).
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
from datetime import datetime, timezone
from typing import Any

import pandas as pd

from lakehouse.gold import _merge_delta_incremental

logger = logging.getLogger("lakehouse.gold_datasets")

_PII_SALT = os.environ.get("LAKEHOUSE_PII_SALT", "")


def _pg_conn() -> Any:
    import psycopg2

    dsn = os.environ.get("DATABASE_URL") or os.environ.get("LAKEHOUSE_PG_DSN")
    if not dsn:
        raise RuntimeError(
            "gold_datasets_db_unconfigured: set DATABASE_URL or LAKEHOUSE_PG_DSN — "
            "training sets are built from real rows only"
        )
    conn = psycopg2.connect(dsn)
    conn.autocommit = True
    return conn


def _pseudonym(value: Any) -> str | None:
    """HMAC-SHA256 pseudonym; null stays null. Fails loud without a salt."""
    if value is None:
        return None
    if not _PII_SALT:
        raise RuntimeError(
            "gold_datasets_pii_salt_unset: LAKEHOUSE_PII_SALT required to pseudonymise "
            "claimant ids (NDPR) — refusing to emit raw identifiers"
        )
    return hmac.new(_PII_SALT.encode(), str(value).encode(), hashlib.sha256).hexdigest()


def _query(conn: Any, sql: str) -> pd.DataFrame:
    import psycopg2.extras

    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql)
        return pd.DataFrame([dict(r) for r in cur.fetchall()])


# ── gold_claim_outcomes ──────────────────────────────────────────────────────

def build_gold_claim_outcomes(config: Any, checkpoint_store: Any) -> int:
    """One row per claim: risk features at intake + routing + final outcome."""
    conn = _pg_conn()
    try:
        df = _query(conn, """
            SELECT c.id AS claim_id,
                   c."claimantId" AS claimant_id,
                   c."policyId" AS policy_id,
                   c."claimType" AS claim_type,
                   c."claimedAmount"::numeric AS claimed_amount,
                   c."approvedAmount"::numeric AS approved_amount,
                   c.status AS final_status,
                   c."isFraudSuspected" AS fraud_confirmed,
                   c."fraudScore" AS fraud_score_at_intake,
                   d.route AS stp_route,
                   d.tier_config_id AS stp_tier_config_id,
                   c."reportedDate" AS reported_at,
                   c."updatedAt" AS outcome_at
            FROM claims c
            LEFT JOIN LATERAL (
                SELECT route, tier_config_id FROM claim_stp_decisions s
                WHERE s.claim_id = c.id ORDER BY s.id DESC LIMIT 1
            ) d ON true
            WHERE c.status IN ('paid', 'approved', 'partially_approved', 'rejected')
        """)
    finally:
        conn.close()
    if df.empty:
        logger.info("gold_claim_outcomes: no settled claims yet")
        return 0

    df["claimant_pseudonym"] = df["claimant_id"].map(_pseudonym)
    df = df.drop(columns=["claimant_id"])
    df["computed_at"] = datetime.now(timezone.utc)

    rows = _merge_delta_incremental(
        _path(config, "LAKEHOUSE_GOLD_CLAIM_OUTCOMES_PATH", "s3://gold/claim_outcomes"),
        df, "claim_id", config.delta_storage_options(),
    )
    checkpoint_store.save("gold_claim_outcomes", "gold.claim_outcomes", datetime.now(timezone.utc), rows, success=True)
    return rows


# ── gold_pricing_adequacy ────────────────────────────────────────────────────

def build_gold_pricing_adequacy(config: Any, checkpoint_store: Any) -> int:
    """One row per policy: priced premium vs developed claim cost."""
    conn = _pg_conn()
    try:
        df = _query(conn, """
            SELECT p.id AS policy_id,
                   p."coverageType" AS coverage_type,
                   p."sumInsured"::numeric AS sum_insured,
                   p."annualPremium"::numeric AS annual_premium,
                   p."startDate" AS start_date,
                   p."endDate" AS end_date,
                   COUNT(c.id) FILTER (
                     WHERE c.status IN ('paid', 'approved', 'partially_approved')) AS settled_claim_count,
                   COALESCE(SUM(c."approvedAmount"::numeric) FILTER (
                     WHERE c.status IN ('paid', 'approved', 'partially_approved')), 0) AS claim_cost
            FROM policies p
            LEFT JOIN claims c ON c."policyId" = p.id
            WHERE p.status = 'active'
            GROUP BY p.id, p."coverageType", p."sumInsured", p."annualPremium", p."startDate", p."endDate"
        """)
    finally:
        conn.close()
    if df.empty:
        logger.info("gold_pricing_adequacy: no active policies yet")
        return 0

    df["exposure_years"] = (
        (pd.to_datetime(df["end_date"], utc=True) - pd.to_datetime(df["start_date"], utc=True))
        .dt.days.clip(lower=1) / 365.25
    )
    df["loss_ratio"] = df.apply(
        lambda r: float(r["claim_cost"]) / float(r["annual_premium"]) if float(r["annual_premium"]) > 0 else None,
        axis=1,
    )
    df["computed_at"] = datetime.now(timezone.utc)

    rows = _merge_delta_incremental(
        _path(config, "LAKEHOUSE_GOLD_PRICING_ADEQUACY_PATH", "s3://gold/pricing_adequacy"),
        df, "policy_id", config.delta_storage_options(),
    )
    checkpoint_store.save("gold_pricing_adequacy", "gold.pricing_adequacy", datetime.now(timezone.utc), rows, success=True)
    return rows


# ── gold_fraud_labeled ───────────────────────────────────────────────────────

def build_gold_fraud_labeled(config: Any, checkpoint_store: Any) -> int:
    """One row per fraud assessment: heuristic features + GNN version + final label."""
    conn = _pg_conn()
    try:
        df = _query(conn, """
            SELECT f.id AS assessment_id,
                   f."claimId" AS claim_id,
                   f.score::numeric AS heuristic_score,
                   f."riskBand" AS risk_band,
                   f."modelVersion" AS model_version,
                   f.features AS feature_breakdown,
                   c."isFraudSuspected" AS fraud_label,
                   c.status AS claim_status,
                   f."createdAt" AS assessed_at
            FROM fraud_assessments f
            JOIN claims c ON c.id = f."claimId"
            WHERE c.status IN ('paid', 'approved', 'partially_approved', 'rejected')
        """)
    finally:
        conn.close()
    if df.empty:
        logger.info("gold_fraud_labeled: no labeled assessments yet")
        return 0

    df["computed_at"] = datetime.now(timezone.utc)
    rows = _merge_delta_incremental(
        _path(config, "LAKEHOUSE_GOLD_FRAUD_LABELED_PATH", "s3://gold/fraud_labeled"),
        df, "assessment_id", config.delta_storage_options(),
    )
    checkpoint_store.save("gold_fraud_labeled", "gold.fraud_labeled", datetime.now(timezone.utc), rows, success=True)
    return rows


# ── gold_churn_cohorts ───────────────────────────────────────────────────────

def build_gold_churn_cohorts(config: Any, checkpoint_store: Any) -> int:
    """One row per policy reaching renewal: renewed/lapsed + payment history."""
    conn = _pg_conn()
    try:
        df = _query(conn, """
            SELECT p.id AS policy_id,
                   p."coverageType" AS coverage_type,
                   p."annualPremium"::numeric AS annual_premium,
                   p."endDate" AS renewal_due,
                   EXISTS(
                     SELECT 1 FROM policies p2
                     WHERE p2."customerId" = p."customerId"
                       AND p2."coverageType" = p."coverageType"
                       AND p2."startDate" > p."endDate"
                   ) AS renewed,
                   (SELECT COUNT(*) FROM transactions t
                     WHERE t.metadata->>'policyId' = p.id::text) AS payment_count
            FROM policies p
            WHERE p."endDate" < NOW()
        """)
    finally:
        conn.close()
    if df.empty:
        logger.info("gold_churn_cohorts: no matured policies yet")
        return 0

    df["computed_at"] = datetime.now(timezone.utc)
    rows = _merge_delta_incremental(
        _path(config, "LAKEHOUSE_GOLD_CHURN_COHORTS_PATH", "s3://gold/churn_cohorts"),
        df, "policy_id", config.delta_storage_options(),
    )
    checkpoint_store.save("gold_churn_cohorts", "gold.churn_cohorts", datetime.now(timezone.utc), rows, success=True)
    return rows


# ── gold_uw_rule_hits ────────────────────────────────────────────────────────

def build_gold_uw_rule_hits(config: Any, checkpoint_store: Any) -> int:
    """One row per appetite decision (outbox payload) joined to application outcome."""
    conn = _pg_conn()
    try:
        df = _query(conn, """
            SELECT o.id AS event_id,
                   (o.payload->>'applicationId')::int AS application_id,
                   (o.payload->>'ruleId')::int AS rule_id,
                   o.payload->>'decision' AS decision,
                   (o.payload->>'sumInsured')::numeric AS sum_insured,
                   o.payload->>'coverageType' AS coverage_type,
                   u.status AS application_status,
                   o.created_at AS decided_at
            FROM outbox_messages o
            LEFT JOIN underwriting_applications u ON u.id = (o.payload->>'applicationId')::int
            WHERE o.topic = 'uw.appetite_decision'
        """)
    finally:
        conn.close()
    if df.empty:
        logger.info("gold_uw_rule_hits: no appetite decisions logged yet")
        return 0

    df["computed_at"] = datetime.now(timezone.utc)
    rows = _merge_delta_incremental(
        _path(config, "LAKEHOUSE_GOLD_UW_RULE_HITS_PATH", "s3://gold/uw_rule_hits"),
        df, "event_id", config.delta_storage_options(),
    )
    checkpoint_store.save("gold_uw_rule_hits", "gold.uw_rule_hits", datetime.now(timezone.utc), rows, success=True)
    return rows


def _path(config: Any, env_key: str, default: str) -> str:
    """Dataset path: env override, else the documented gold-bucket default."""
    return os.environ.get(env_key, default)


BUILDERS = {
    "gold_claim_outcomes": build_gold_claim_outcomes,
    "gold_pricing_adequacy": build_gold_pricing_adequacy,
    "gold_fraud_labeled": build_gold_fraud_labeled,
    "gold_churn_cohorts": build_gold_churn_cohorts,
    "gold_uw_rule_hits": build_gold_uw_rule_hits,
}
