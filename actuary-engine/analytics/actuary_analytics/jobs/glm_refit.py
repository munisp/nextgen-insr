"""glm_refit.py — 2026-12-03 (W32 P2 #12, J21)

Quarterly GLM pricing refit on the platform's REAL policy/claims data
(gold_pricing_adequacy equivalent, built on the fly from Postgres):

  exposure : one row per policy — earned years from startDate/endDate
  claims   : count of settled claims per policy
  severity : average approved amount per settled claim
  cat vars : coverage_type (the only categorical rating variable honestly
             available on every policy row)

The fitted Poisson/Gamma GLMs (real statsmodels fits — freqsev.glm) are
packaged via freqsev.artefact.build_artefact and returned with metrics.
NOTHING is promoted here: the caller (Temporal J21 activity) registers the
artefact as a `candidate` in act_model_registry and promotion flows through
the governance lifecycle (validated → approved with NAICOM filing ref).

Fail-closed: no database or fewer than MIN_POLICIES policies →
DataSourceUnavailableError / ValueError, never a fabricated artefact.
"""

from __future__ import annotations

import logging
import os
from typing import Any

import pandas as pd

from actuary_analytics.freqsev.artefact import build_artefact, dataset_hash
from actuary_analytics.freqsev.glm import GLMConfig, train_freq_sev
from actuary_analytics.reserving.data_source import DataSourceUnavailableError

logger = logging.getLogger(__name__)

MIN_POLICIES = 100  # statistical floor — a GLM on less is not an honest refit


def _load_pricing_frame(database_url: str) -> pd.DataFrame:
    """Build the pricing adequacy frame from real Postgres rows."""
    try:
        import psycopg2
        import psycopg2.extras
    except ImportError as exc:  # pragma: no cover
        raise DataSourceUnavailableError("psycopg2") from exc
    try:
        conn = psycopg2.connect(database_url)
        conn.autocommit = True
    except Exception as exc:
        raise DataSourceUnavailableError(f"pricing database ({exc})") from exc
    try:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                """
                SELECT p.id AS policy_id, p."coverageType" AS coverage_type,
                       p."startDate" AS start_date, p."endDate" AS end_date,
                       COUNT(c.id) FILTER (WHERE c.status IN ('paid', 'approved', 'partially_approved')) AS claims,
                       AVG(c."approvedAmount"::numeric) FILTER (WHERE c.status IN ('paid', 'approved', 'partially_approved')) AS severity
                FROM policies p
                LEFT JOIN claims c ON c."policyId" = p.id
                WHERE p.status = 'active'
                GROUP BY p.id, p."coverageType", p."startDate", p."endDate"
                """
            )
            rows = [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()
    if not rows:
        raise DataSourceUnavailableError("pricing adequacy frame (no active policies)")
    df = pd.DataFrame(rows)
    start = pd.to_datetime(df["start_date"], utc=True, errors="coerce")
    end = pd.to_datetime(df["end_date"], utc=True, errors="coerce")
    df["exposure"] = ((end - start).dt.days.clip(lower=1) / 365.25).astype(float)
    df["claims"] = df["claims"].astype(int)
    df["severity"] = df["severity"].astype(float).fillna(0.0)
    df["coverage_type"] = df["coverage_type"].fillna("unknown").astype(str)
    return df


def run_glm_refit(
    *,
    product_line: str = "all",
    version: str | None = None,
    min_policies: int = MIN_POLICIES,
) -> dict[str, Any]:
    """Fit freq/sev GLMs on real data; return artefact + metrics + dataset hash."""
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        raise DataSourceUnavailableError("DATABASE_URL")

    df = _load_pricing_frame(database_url)
    if len(df) < min_policies:
        raise ValueError(
            f"glm_refit_insufficient_data: {len(df)} active policies < floor {min_policies} — "
            "refit refused (a GLM fitted below the statistical floor is not an honest candidate)"
        )

    config = GLMConfig(
        product_line=product_line,
        version=version or pd.Timestamp.now(tz="UTC").strftime("%Y.%m"),
        cat_vars=("coverage_type",),
    )
    fitted = train_freq_sev(df, config)

    fitted_at = pd.Timestamp.now(tz="UTC").isoformat()
    artefact = build_artefact(fitted, df, trained_at=fitted_at)
    artefact["dataset_hash"] = dataset_hash(df)

    # Honest headline metrics from the real fits (fittedvalues are on the
    # response scale including the log-exposure offset).
    exposure_total = float(df["exposure"].sum())
    metrics = {
        "policies": int(len(df)),
        "total_exposure_years": round(exposure_total, 2),
        "observed_frequency": round(float(df["claims"].sum()) / exposure_total, 6),
        "fitted_frequency": round(float(fitted.freq.fittedvalues.sum()) / exposure_total, 6),
        "claim_positive_rate": round(float((df["claims"] > 0).mean()), 6),
        "freq_deviance": round(float(fitted.freq.deviance), 4),
        "sev_deviance": round(float(fitted.sev.deviance), 4),
    }
    return {
        "artefact": artefact,
        "metrics": metrics,
        "config": {
            "product_line": config.product_line,
            "version": config.version,
            "cat_vars": list(config.cat_vars),
        },
        "dataset_hash": artefact["dataset_hash"],
        "fitted_at": fitted_at,
    }
