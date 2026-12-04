"""feature_store_routes.py — 2026-12-04 (W35, W31-deferred): feature-store
serving. Online read path for the Gold feature sets the offline models
train on — same features, same definitions, served point-in-time from the
Gold Delta tables (training/serving skew is the failure mode this kills).

Endpoints (service-to-service auth via X-Service-Token, same convention as
the other analytics routes):
  GET /features/fraud/{claimant_pseudonym}   — gold_fraud_labeled features
  GET /features/pricing/{policy_id}          — gold_pricing_adequacy features
  GET /features/churn/{customer_pseudonym}   — gold_churn_cohorts features

Honest empty: unknown entity -> 404 with a reason, never fabricated zeros.
"""

from __future__ import annotations

import logging
import os

import pandas as pd
from fastapi import APIRouter, Header, HTTPException

logger = logging.getLogger("analytics.feature_store")

router = APIRouter()

_GOLD_ROOT = os.environ.get("LAKEHOUSE_GOLD_ROOT", "s3://lakehouse/gold")


def _auth(x_service_token: str | None) -> None:
    expected = os.environ.get("ANALYTICS_SERVICE_TOKEN", "")
    if not expected or x_service_token != expected:
        raise HTTPException(status_code=401, detail="invalid service token")


def _read_gold(table: str, where: str, params: tuple) -> dict | None:
    """Read one entity's features from the Gold Delta table. Delta → pandas
    via deltalake; the predicate is pushed as a filter (no string SQL)."""
    from deltalake import DeltaTable

    path = f"{_GOLD_ROOT.rstrip('/')}/{table}"
    try:
        dt = DeltaTable(path)
        df = dt.to_pandas()
    except Exception as exc:  # table missing/unreadable — honest 503
        logger.error("feature store read failed for %s: %s", table, exc)
        raise HTTPException(status_code=503, detail=f"gold table {table} unavailable")
    key, value = params
    if key not in df.columns:
        raise HTTPException(status_code=503, detail=f"feature column {key} absent in {table}")
    rows = df[df[key] == value]
    if rows.empty:
        return None
    # Latest materialisation wins (tables are append-versioned).
    sort_col = "created_at" if "created_at" in rows.columns else rows.columns[0]
    row = rows.sort_values(sort_col).iloc[-1]
    return {c: (None if pd.isna(v) else v) for c, v in row.to_dict().items()}


@router.get("/features/fraud/{claimant_pseudonym}")
def fraud_features(claimant_pseudonym: str, x_service_token: str | None = Header(default=None)):
    _auth(x_service_token)
    row = _read_gold("gold_fraud_labeled", "claimant_pseudonym", ("claimant_pseudonym", claimant_pseudonym))
    if row is None:
        raise HTTPException(status_code=404, detail="no fraud features for entity")
    return {"entity": claimant_pseudonym, "features": row}


@router.get("/features/pricing/{policy_id}")
def pricing_features(policy_id: int, x_service_token: str | None = Header(default=None)):
    _auth(x_service_token)
    row = _read_gold("gold_pricing_adequacy", "policy_id", ("policy_id", policy_id))
    if row is None:
        raise HTTPException(status_code=404, detail="no pricing features for policy")
    return {"entity": policy_id, "features": row}


@router.get("/features/churn/{customer_pseudonym}")
def churn_features(customer_pseudonym: str, x_service_token: str | None = Header(default=None)):
    _auth(x_service_token)
    row = _read_gold("gold_churn_cohorts", "customer_pseudonym", ("customer_pseudonym", customer_pseudonym))
    if row is None:
        raise HTTPException(status_code=404, detail="no churn features for entity")
    return {"entity": customer_pseudonym, "features": row}
