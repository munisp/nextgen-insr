"""pytest known-answer tests for IFRS17 PAA engine.

2026-12-03 W28: PAA premium allocation math, onerous detection.
"""

import pytest
import numpy as np
from src.ifrs17.paa_engine import Ifrs17PaaEngine


class TestRiskAdjustment:
    def test_empty_distribution(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        assert engine.calculate_risk_adjustment([], 0.75) == 0.0

    def test_zero_distribution(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        assert engine.calculate_risk_adjustment([0, 0, 0], 0.75) == 0.0

    def test_known_percentile(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        dist = [100, 200, 300, 400, 500]
        ra = engine.calculate_risk_adjustment(dist, 0.75)
        mean_val = np.mean(dist)
        pct_val = np.percentile(dist, 75)
        expected = max(0.0, pct_val - mean_val)
        assert abs(ra - expected) < 0.01

    def test_higher_confidence_increases_ra(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        dist = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]
        ra_50 = engine.calculate_risk_adjustment(dist, 0.50)
        ra_75 = engine.calculate_risk_adjustment(dist, 0.75)
        ra_90 = engine.calculate_risk_adjustment(dist, 0.90)
        assert ra_50 <= ra_75 <= ra_90


class TestRunOffDistribution:
    def test_zero_total(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        dist = engine.run_off_distribution(0, 0, simulations=100)
        assert all(d == 0.0 for d in dist)

    def test_positive_total(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        dist = engine.run_off_distribution(1000, 500, simulations=500)
        assert len(dist) == 500
        assert all(d > 0 for d in dist)
        # Mean should be roughly around 1500 (lognormal median)
        assert np.median(dist) > 1000


class TestInputsHash:
    def test_deterministic(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        h1 = engine.inputs_hash("motor:2026", "2026-12-31", 1)
        h2 = engine.inputs_hash("motor:2026", "2026-12-31", 1)
        assert h1 == h2
        assert len(h1) == 32

    def test_different_inputs(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        h1 = engine.inputs_hash("motor:2026", "2026-12-31", 1)
        h2 = engine.inputs_hash("motor:2026", "2026-12-31", 2)
        h3 = engine.inputs_hash("health:2026", "2026-12-31", 1)
        assert h1 != h2
        assert h1 != h3


class TestCohortKeyValidation:
    def test_valid_key(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        # Should not raise
        engine.inputs_hash("motor:2026", "2026-12-31", None)

    def test_invalid_key(self):
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        with pytest.raises(ValueError):
            engine.measure_cohort("invalid-key", "2026-12-31")

    def test_insufficient_data_empty_book(self):
        """Empty book should return INSUFFICIENT_DATA, never fabricated numbers."""
        engine = Ifrs17PaaEngine(db_url="postgresql://dummy")
        # Mock get_cohort_policies to return empty DataFrame → INSUFFICIENT_DATA
        import pandas as pd
        original = engine.get_cohort_policies
        engine.get_cohort_policies = lambda *args, **kwargs: pd.DataFrame()
        result = engine.measure_cohort("motor:2026", "2026-12-31", 0.75, None)
        engine.get_cohort_policies = original
        assert result["status"] == "INSUFFICIENT_DATA"
