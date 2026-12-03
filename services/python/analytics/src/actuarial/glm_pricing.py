"""GLM Pricing Engine — Poisson frequency + Gamma severity GLMs.

Real models trained on DB data via statsmodels. No synthetic training data
on the production path — if the DB is empty, returns INSUFFICIENT_DATA.

2026-12-06 W27: actuarial methods core, part 1 of 2.
"""

import hashlib
import json
import logging
import os
from typing import Dict, Any, List, Optional, Tuple
import numpy as np
import pandas as pd

from .credibility import buhlmann_straub_k, buhlmann_straub_blend, InsufficientDataError
from .data_source import ActuarialDataSource

logger = logging.getLogger(__name__)


def _code_version() -> str:
    """Return a stable code version identifier."""
    return os.getenv("GIT_COMMIT", "w27-unknown")


class GlmPricingEngine:
    """Poisson frequency + Gamma severity GLMs with Bühlmann-Straub blending."""

    MIN_ROWS_FOR_GLM = 30
    MIN_CLAIMS_FOR_SEVERITY = 10

    def __init__(self, data_source: Optional[ActuarialDataSource] = None):
        self.data = data_source or ActuarialDataSource()

    def _check_data(self, df: pd.DataFrame, context: str) -> None:
        if df.empty or len(df) < self.MIN_ROWS_FOR_GLM:
            raise InsufficientDataError(
                f"{context}: need >= {self.MIN_ROWS_FOR_GLM} rows, got {len(df)}"
            )

    def _build_features(self, df: pd.DataFrame) -> Tuple[pd.DataFrame, List[str]]:
        """Build modeling features from raw policy/claim data.

        2026-12-04 (W34, W27 ticket "GLM features"): expanded beyond the two
        log-money proxies with REAL columns the data source already returns:

          - exposure_years: policy duration (end_date - start_date) — the
            honest Poisson exposure term (replaces the log(annual_premium)
            exposure proxy at fit time; premium stays as a covariate).
          - log_report_delay_days: FNOL reporting delay (claims only) — a
            classic severity driver in Nigerian motor/health portfolios.

        Every feature degrades honestly: missing dates → exposure 1.0y
        (annual contract convention); missing delay → column dropped from
        the formula (feature list returned reflects what was USED).
        """
        df = df.copy()
        df["sum_insured"] = pd.to_numeric(df.get("sum_insured", 0), errors="coerce").fillna(0)
        df["annual_premium"] = pd.to_numeric(df.get("annual_premium", 0), errors="coerce").fillna(0)
        df["log_sum_insured"] = np.log1p(df["sum_insured"])
        df["log_annual_premium"] = np.log1p(df["annual_premium"])
        feature_cols = ["log_sum_insured", "log_annual_premium"]

        # Real exposure: policy duration in years (clipped to a sane band).
        if "start_date" in df.columns and "end_date" in df.columns:
            start = pd.to_datetime(df["start_date"], errors="coerce")
            end = pd.to_datetime(df["end_date"], errors="coerce")
            df["exposure_years"] = ((end - start).dt.days / 365.25).clip(lower=0.05, upper=5.0).fillna(1.0)
        else:
            df["exposure_years"] = 1.0

        # Reporting delay (claims frames only).
        if "incident_date" in df.columns and "reported_date" in df.columns:
            inc = pd.to_datetime(df["incident_date"], errors="coerce")
            rep = pd.to_datetime(df["reported_date"], errors="coerce")
            delay = (rep - inc).dt.days.clip(lower=0, upper=3650)
            if delay.notna().sum() >= self.MIN_CLAIMS_FOR_SEVERITY:
                df["log_report_delay_days"] = np.log1p(delay.fillna(delay.median()))
                feature_cols.append("log_report_delay_days")

        return df, feature_cols

    def train_frequency_glm(
        self,
        product_line: str,
        period_start: str,
        period_end: str,
    ) -> Dict[str, Any]:
        """Train Poisson GLM for claim frequency.

        Returns dict with model coefficients, relativity factors, and
        portfolio statistics. Raises InsufficientDataError if too sparse.
        """
        df_claims = self.data.get_claims_for_glm(product_line, period_start, period_end)
        df_premiums = self.data.get_premiums_for_glm(product_line, period_start, period_end)

        self._check_data(df_premiums, "Premium exposure data")

        # Exposure = count of distinct policies with paid premium
        exposure_count = df_premiums["policy_id"].nunique()
        if exposure_count < self.MIN_ROWS_FOR_GLM:
            raise InsufficientDataError(
                f"Frequency GLM: need >= {self.MIN_ROWS_FOR_GLM} policies, got {exposure_count}"
            )

        claim_count = len(df_claims)
        if claim_count < 1:
            raise InsufficientDataError(
                f"Frequency GLM: zero claims in period for {product_line}"
            )

        # Aggregate to policy level: claim indicator (0/1) and count
        policy_claims = df_claims.groupby("policy_id").size().reset_index(name="claim_count")
        policy_claims["has_claim"] = (policy_claims["claim_count"] > 0).astype(int)

        # Merge with premium data
        df = df_premiums.merge(policy_claims, on="policy_id", how="left")
        df["claim_count"] = df["claim_count"].fillna(0)
        df["has_claim"] = df["has_claim"].fillna(0)

        df, feature_cols = self._build_features(df)

        # Poisson GLM with log link, exposure = 1 (each policy is one unit)
        # In a fuller implementation, exposure would be policy duration in years
        try:
            import statsmodels.api as sm
            import statsmodels.formula.api as smf
        except ImportError as e:
            raise RuntimeError("statsmodels is required for GLM training") from e

        # Use the feature columns in a formula
        formula = "claim_count ~ " + " + ".join(feature_cols)
        try:
            # 2026-12-04 (W34): exposure offset = REAL policy duration in
            # years (was log(annual_premium) — a premium proxy is not an
            # exposure measure and biases frequency relativity).
            model = smf.glm(
                formula=formula,
                data=df,
                family=sm.families.Poisson(link=sm.families.links.Log()),
                offset=np.log(df["exposure_years"]),
            ).fit()
        except Exception as e:
            logger.error("Poisson GLM fit failed: %s", e)
            raise InsufficientDataError(f"Poisson GLM fit failed: {e}") from e

        # Relativity: exp(coefficient) for each feature
        relativity = {}
        for name, val in model.params.items():
            if name == "Intercept":
                relativity["base"] = round(float(np.exp(val)), 6)
            else:
                relativity[name] = round(float(np.exp(val)), 6)

        # 2026-12-04 (W34): per exposure-year (was per policy-count).
        portfolio_freq = float(df["claim_count"].sum() / df["exposure_years"].sum())

        return {
            "model_type": "freq_glm_poisson",
            "product_line": product_line,
            "period": {"start": period_start, "end": period_end},
            "exposure_count": int(exposure_count),
            "claim_count": int(claim_count),
            "portfolio_frequency": round(portfolio_freq, 6),
            "aic": round(float(model.aic), 2),
            "deviance": round(float(model.deviance), 4),
            "relativity": relativity,
            "coefficients": {k: round(float(v), 6) for k, v in model.params.to_dict().items()},
            "pvalues": {k: round(float(v), 6) for k, v in model.pvalues.to_dict().items()},
        }

    def train_severity_glm(
        self,
        product_line: str,
        period_start: str,
        period_end: str,
    ) -> Dict[str, Any]:
        """Train Gamma GLM for claim severity (paid amount per claim).

        Only rows with paid_amount > 0 are used. Raises InsufficientDataError
        if too few positive claims.
        """
        df_claims = self.data.get_claims_for_glm(product_line, period_start, period_end)

        if df_claims.empty:
            raise InsufficientDataError("Severity GLM: no claims in period")

        df_claims["paid_amount"] = pd.to_numeric(
            df_claims.get("paid_amount", 0), errors="coerce"
        ).fillna(0)
        df_pos = df_claims[df_claims["paid_amount"] > 0].copy()

        if len(df_pos) < self.MIN_CLAIMS_FOR_SEVERITY:
            raise InsufficientDataError(
                f"Severity GLM: need >= {self.MIN_CLAIMS_FOR_SEVERITY} positive claims, got {len(df_pos)}"
            )

        df_pos, feature_cols = self._build_features(df_pos)

        try:
            import statsmodels.api as sm
            import statsmodels.formula.api as smf
        except ImportError as e:
            raise RuntimeError("statsmodels is required for GLM training") from e

        formula = "paid_amount ~ " + " + ".join(feature_cols)
        try:
            model = smf.glm(
                formula=formula,
                data=df_pos,
                family=sm.families.Gamma(link=sm.families.links.Log()),
            ).fit()
        except Exception as e:
            logger.error("Gamma GLM fit failed: %s", e)
            raise InsufficientDataError(f"Gamma GLM fit failed: {e}") from e

        relativity = {}
        for name, val in model.params.items():
            if name == "Intercept":
                relativity["base"] = round(float(np.exp(val)), 6)
            else:
                relativity[name] = round(float(np.exp(val)), 6)

        portfolio_sev = float(df_pos["paid_amount"].mean())

        return {
            "model_type": "sev_glm_gamma",
            "product_line": product_line,
            "period": {"start": period_start, "end": period_end},
            "positive_claims": int(len(df_pos)),
            "portfolio_severity": round(portfolio_sev, 2),
            "aic": round(float(model.aic), 2),
            "deviance": round(float(model.deviance), 4),
            "relativity": relativity,
            "coefficients": {k: round(float(v), 6) for k, v in model.params.to_dict().items()},
            "pvalues": {k: round(float(v), 6) for k, v in model.pvalues.to_dict().items()},
        }

    def blended_pure_premium(
        self,
        product_line: str,
        period_start: str,
        period_end: str,
        segment_col: str = "coverage_type",
    ) -> Dict[str, Any]:
        """Run full pipeline: freq GLM + sev GLM + Bühlmann-Straub blending.

        Returns a dict with frequency, severity, and blended premium per
        segment, plus portfolio-level statistics.
        """
        freq_result = self.train_frequency_glm(product_line, period_start, period_end)
        sev_result = self.train_severity_glm(product_line, period_start, period_end)

        # For Bühlmann-Straub, segment by the requested column.
        # In this minimal implementation we use the product line as one segment
        # with annual observations if multiple years are available.
        # A fuller implementation would segment by territory, vehicle band, etc.
        df_claims = self.data.get_claims_for_glm(product_line, period_start, period_end)
        df_claims["paid_amount"] = pd.to_numeric(
            df_claims.get("paid_amount", 0), errors="coerce"
        ).fillna(0)
        df_claims["incident_date"] = pd.to_datetime(df_claims["incident_date"])
        df_claims["origin_year"] = df_claims["incident_date"].dt.year

        # Build segment-level data for credibility
        segment_data = []
        for year, grp in df_claims.groupby("origin_year"):
            pos = grp[grp["paid_amount"] > 0]
            if len(pos) == 0:
                continue
            exposures = [len(grp)]  # policy-count proxy
            observations = [pos["paid_amount"].mean()]
            segment_data.append({
                "segment_id": str(year),
                "exposures": exposures,
                "observations": observations,
            })

        portfolio_mean = sev_result["portfolio_severity"] * freq_result["portfolio_frequency"]

        blended = {}
        if len(segment_data) >= 2:
            try:
                k = buhlmann_straub_k(segment_data)
                blended = buhlmann_straub_blend(segment_data, portfolio_mean, k)
            except InsufficientDataError as e:
                logger.warning("Bühlmann-Straub skipped: %s", e)
                for seg in segment_data:
                    blended[seg["segment_id"]] = {
                        "z": 0.0,
                        "segment_mean": seg["observations"][0],
                        "blended": portfolio_mean,
                    }
        else:
            blended = {
                "portfolio": {
                    "z": 0.0,
                    "segment_mean": portfolio_mean,
                    "blended": portfolio_mean,
                }
            }

        return {
            "product_line": product_line,
            "period": {"start": period_start, "end": period_end},
            "code_version": _code_version(),
            "frequency": freq_result,
            "severity": sev_result,
            "portfolio_pure_premium": round(portfolio_mean, 4),
            "blended_premium": blended,
        }
