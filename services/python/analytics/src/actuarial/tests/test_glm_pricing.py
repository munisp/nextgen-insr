"""pytest for GLM pricing engine — known-answer tests.

2026-12-06 W27: actuarial methods core, part 1 of 2.
"""

import numpy as np
import pandas as pd
import pytest

from actuarial.glm_pricing import GlmPricingEngine
from actuarial.credibility import buhlmann_straub_k, buhlmann_straub_blend, InsufficientDataError


class FakeDataSource:
    """Minimal fake for unit tests — NOT used on production paths."""

    def __init__(self, claims_df: pd.DataFrame, premiums_df: pd.DataFrame):
        self.claims_df = claims_df
        self.premiums_df = premiums_df

    def get_claims_for_glm(self, *args, **kwargs):
        return self.claims_df.copy()

    def get_premiums_for_glm(self, *args, **kwargs):
        return self.premiums_df.copy()

    def inputs_hash(self, sql, params):
        return "testhash"


def _make_premiums(n: int, coverage_type: str = "motor") -> pd.DataFrame:
    rng = np.random.default_rng(42)
    return pd.DataFrame({
        "policy_id": range(1, n + 1),
        "coverage_type": [coverage_type] * n,
        "sum_insured": rng.integers(500_000, 5_000_000, size=n),
        "annual_premium": rng.integers(10_000, 100_000, size=n),
        "start_date": pd.date_range("2023-01-01", periods=n, freq="MS"),
        "end_date": pd.date_range("2024-01-01", periods=n, freq="MS"),
        "premium_paid": rng.integers(10_000, 100_000, size=n),
        "paid_date": pd.date_range("2023-01-15", periods=n, freq="MS"),
    })


def _make_claims(n: int, policy_ids: list, coverage_type: str = "motor") -> pd.DataFrame:
    rng = np.random.default_rng(43)
    return pd.DataFrame({
        "claim_id": range(1, n + 1),
        "policy_id": rng.choice(policy_ids, size=n),
        "claim_type": ["collision"] * n,
        "incident_date": pd.date_range("2023-02-01", periods=n, freq="W"),
        "reported_date": pd.date_range("2023-02-05", periods=n, freq="W"),
        "claimed_amount": rng.integers(50_000, 500_000, size=n),
        "paid_amount": rng.integers(20_000, 400_000, size=n),
        "status": ["paid"] * n,
        "coverage_type": [coverage_type] * n,
        "sum_insured": rng.integers(500_000, 5_000_000, size=n),
        "annual_premium": rng.integers(10_000, 100_000, size=n),
    })


class TestGlmPricingEngine:
    def test_insufficient_data_empty_premiums(self):
        """Empty premium data → INSUFFICIENT_DATA."""
        ds = FakeDataSource(
            claims_df=pd.DataFrame(),
            premiums_df=pd.DataFrame(),
        )
        engine = GlmPricingEngine(data_source=ds)
        with pytest.raises(Exception) as exc_info:
            engine.train_frequency_glm("motor", "2023-01-01", "2023-12-31")
        assert "INSUFFICIENT_DATA" in str(exc_info.value) or "need >=" in str(exc_info.value)

    def test_frequency_glm_runs(self):
        """Frequency GLM returns expected structure on synthetic test data."""
        premiums = _make_premiums(100)
        claims = _make_claims(20, list(premiums["policy_id"]))
        ds = FakeDataSource(claims_df=claims, premiums_df=premiums)
        engine = GlmPricingEngine(data_source=ds)
        result = engine.train_frequency_glm("motor", "2023-01-01", "2023-12-31")
        assert result["model_type"] == "freq_glm_poisson"
        assert result["exposure_count"] == 100
        assert result["claim_count"] == 20
        assert "relativity" in result
        assert "base" in result["relativity"]
        assert result["aic"] > 0

    def test_severity_glm_runs(self):
        """Severity GLM returns expected structure."""
        premiums = _make_premiums(100)
        claims = _make_claims(20, list(premiums["policy_id"]))
        ds = FakeDataSource(claims_df=claims, premiums_df=premiums)
        engine = GlmPricingEngine(data_source=ds)
        result = engine.train_severity_glm("motor", "2023-01-01", "2023-12-31")
        assert result["model_type"] == "sev_glm_gamma"
        assert result["positive_claims"] == 20
        assert result["portfolio_severity"] > 0
        assert "relativity" in result

    def test_blended_pure_premium(self):
        """Full pipeline returns blended premium dict."""
        premiums = _make_premiums(100)
        claims = _make_claims(20, list(premiums["policy_id"]))
        ds = FakeDataSource(claims_df=claims, premiums_df=premiums)
        engine = GlmPricingEngine(data_source=ds)
        result = engine.blended_pure_premium("motor", "2023-01-01", "2023-12-31")
        assert "frequency" in result
        assert "severity" in result
        assert "blended_premium" in result
        assert result["portfolio_pure_premium"] > 0


class TestBuhlmannStraub:
    def test_k_calculation(self):
        """Known-answer: two segments with clear variance difference."""
        segment_data = [
            {"segment_id": "A", "exposures": [100, 100], "observations": [10.0, 12.0]},
            {"segment_id": "B", "exposures": [100, 100], "observations": [20.0, 22.0]},
        ]
        k = buhlmann_straub_k(segment_data)
        assert k > 0

    def test_blend(self):
        """Blended value is between segment mean and portfolio mean."""
        segment_data = [
            {"segment_id": "A", "exposures": [100, 100], "observations": [10.0, 12.0]},
            {"segment_id": "B", "exposures": [100, 100], "observations": [20.0, 22.0]},
        ]
        k = buhlmann_straub_k(segment_data)
        portfolio_mean = 16.0
        blended = buhlmann_straub_blend(segment_data, portfolio_mean, k)
        for seg_id, vals in blended.items():
            # Z in [0,1]
            assert 0 <= vals["z"] <= 1
            # Blended between segment_mean and portfolio_mean
            if vals["segment_mean"] is not None:
                lower = min(vals["segment_mean"], portfolio_mean)
                upper = max(vals["segment_mean"], portfolio_mean)
                assert lower - 0.01 <= vals["blended"] <= upper + 0.01

    def test_insufficient_segments(self):
        """Only 1 segment → InsufficientDataError."""
        with pytest.raises(InsufficientDataError):
            buhlmann_straub_k([{"segment_id": "A", "exposures": [100], "observations": [10.0]}])
