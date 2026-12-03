"""pytest for IBNR engine — known-answer tests.

2026-12-06 W27: actuarial methods core, part 1 of 2.
"""

import numpy as np
import pandas as pd
import pytest

from actuarial.ibnr_engine import (
    build_triangle,
    chain_ladder,
    bornhuetter_ferguson,
    IbnrEngine,
    InsufficientDataError,
)


class TestBuildTriangle:
    def test_basic_triangle(self):
        """Known-answer: 2 origin years, 3 dev periods."""
        df = pd.DataFrame({
            "origin_year": [2020, 2020, 2020, 2021, 2021],
            "dev_period": [0, 1, 2, 0, 1],
            "paid_amount": [100, 150, 200, 80, 130],
        })
        tri, origins = build_triangle(df, max_dev=3)
        assert origins == [2020, 2021]
        assert tri[0, 0] == 100
        assert tri[0, 1] == 150
        assert tri[0, 2] == 200
        assert tri[1, 0] == 80
        assert tri[1, 1] == 130
        assert np.isnan(tri[1, 2])


class TestChainLadder:
    def test_known_answer(self):
        """Hand-computed: simple 2×2 triangle."""
        # Origin 0: [100, 150]  → factor = 150/100 = 1.5
        # Origin 1: [80,  NaN]  → ultimate = 80 * 1.5 = 120
        # IBNR = 120 - 80 = 40
        triangle = np.array([[100, 150], [80, np.nan]])
        ultimates, factors, ibnr = chain_ladder(triangle)
        assert factors == [1.5]
        assert ultimates[0] == 150  # already known
        assert ultimates[1] == 120  # 80 * 1.5
        assert ibnr[0] == 0         # 150 - 150
        assert ibnr[1] == 40        # 120 - 80

    def test_three_periods(self):
        """3×3 triangle with known factors."""
        triangle = np.array([
            [100, 160, 200],
            [90, 144, np.nan],
            [80, np.nan, np.nan],
        ])
        # Factor 0→1: (160+144)/(100+90) = 304/190 = 1.6
        # Factor 1→2: 200/160 = 1.25
        ultimates, factors, ibnr = chain_ladder(triangle)
        assert pytest.approx(factors[0], 0.01) == 1.6
        assert pytest.approx(factors[1], 0.01) == 1.25
        # Origin 1 ultimate = 144 * 1.25 = 180
        assert pytest.approx(ultimates[1], 0.01) == 180
        # Origin 2 ultimate = 80 * 1.6 * 1.25 = 160
        assert pytest.approx(ultimates[2], 0.01) == 160

    def test_empty_triangle_raises(self):
        """Empty triangle → InsufficientDataError."""
        with pytest.raises(InsufficientDataError):
            chain_ladder(np.array([]).reshape(0, 0))


class TestBornhuetterFerguson:
    def test_known_answer(self):
        """BF with simple triangle and a-priori ELR = 0.6."""
        triangle = np.array([[100, 150], [80, np.nan]])
        origins = [2020, 2021]
        ep = {2020: 200, 2021: 200}
        # CL % developed at dev 0 = 1 / 1.5 = 0.6667
        # BF ultimate for 2021 = 80 + (1-0.6667)*200*0.6 = 80 + 40 = 120
        ultimates, ibnr, weights = bornhuetter_ferguson(triangle, origins, 0.6, ep)
        assert pytest.approx(ultimates[1], 0.5) == 120
        assert pytest.approx(ibnr[1], 0.5) == 40


class TestIbnrEngine:
    def test_insufficient_data_empty(self):
        """No data → INSUFFICIENT_DATA."""
        class EmptyDS:
            def get_claim_triangle(self, *a, **k):
                return pd.DataFrame()
            def get_incurred_triangle(self, *a, **k):
                return pd.DataFrame()
            def inputs_hash(self, *a, **k):
                return "testhash"

        engine = IbnrEngine(data_source=EmptyDS())
        with pytest.raises(InsufficientDataError):
            engine.run_chain_ladder("motor", "2023-12-31")
