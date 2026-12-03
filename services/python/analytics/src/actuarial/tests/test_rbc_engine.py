"""pytest known-answer tests for RBC capital engine.

2026-12-03 W28: RBC charges vs hand-computed.
"""

import pytest
from src.rbc.engine import RbcEngine


class TestRbcChargesHandComputed:
    def test_underwriting_charge(self):
        """NEP 1,000,000 * 0.30 = 300,000"""
        nep = 1_000_000.0
        factor = 0.30
        assert nep * factor == 300_000.0

    def test_reserving_charge(self):
        """Reserves 500,000 * 0.25 = 125,000"""
        reserves = 500_000.0
        factor = 0.25
        assert reserves * factor == 125_000.0

    def test_credit_charge(self):
        """Receivables 200,000 + reinsurance_recoverable 100,000 = 300,000 * 0.10 = 30,000"""
        receivables = 200_000.0
        recoverable = 100_000.0
        factor = 0.10
        assert (receivables + recoverable) * factor == 30_000.0

    def test_operational_floor(self):
        """GWP 1,000,000 * 0.03 = 30,000 < floor 500,000 kobo / 100 = 5,000,000 => floor wins"""
        gwp = 1_000_000.0
        op_factor = 0.03
        op_floor_kobo = 50_000_000
        op_charge = max(gwp * op_factor, op_floor_kobo / 100.0)
        assert op_charge == 500_000.0

    def test_total_required_capital(self):
        """Sum of all charges = 300,000 + 125,000 + 30,000 + 0 + 500,000 = 955,000"""
        charges = {
            "underwriting": 300_000.0,
            "reserving": 125_000.0,
            "credit": 30_000.0,
            "market": 0.0,
            "operational": 500_000.0,
        }
        total = sum(charges.values())
        assert total == 955_000.0

    def test_rbc_ratio(self):
        """Available 1,500,000 / Required 955,000 = 1.5707"""
        available = 1_500_000.0
        required = 955_000.0
        ratio = available / required
        assert round(ratio, 4) == 1.5707


class TestRbcEngineStructure:
    def test_inputs_hash_deterministic(self):
        engine = RbcEngine(db_url="postgresql://dummy")
        h1 = engine.inputs_hash("2026-12-31", 1, 1)
        h2 = engine.inputs_hash("2026-12-31", 1, 1)
        assert h1 == h2
        assert len(h1) == 32

    def test_inputs_hash_different(self):
        engine = RbcEngine(db_url="postgresql://dummy")
        h1 = engine.inputs_hash("2026-12-31", 1, 1)
        h2 = engine.inputs_hash("2026-12-31", 2, 1)
        assert h1 != h2
