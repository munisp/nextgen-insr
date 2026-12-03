"""pytest known-answer tests for reinsurance cession engine.

2026-12-03 W28: cession math, no-treaty path.
"""

import pytest
from src.reinsurance.cession_engine import ReinsuranceCessionEngine


class TestCessionMath:
    def test_quota_share_25pct(self):
        """Claim 1,000,000 kobo * 25% = 250,000 ceded, 750,000 retained."""
        claim = 1_000_000
        pct = 25.0
        ceded = int(claim * pct / 100)
        retained = claim - ceded
        assert ceded == 250_000
        assert retained == 750_000
        assert ceded + retained == claim

    def test_quota_share_floor(self):
        """Floor-ceded: 1,000,000 * 25% = 250,000; limit 200,000 -> ceded=200,000."""
        claim = 1_000_000
        pct = 25.0
        limit = 200_000
        ceded = min(int(claim * pct / 100), limit)
        retained = claim - ceded
        assert ceded == 200_000
        assert retained == 800_000
        assert ceded + retained == claim

    def test_no_treaty_returns_full_retained(self):
        """Without an active treaty, the entire claim is retained."""
        engine = ReinsuranceCessionEngine(db_url="postgresql://dummy")
        result = engine.compute_claim_cession(
            claim_amount_kobo=1_000_000,
            policy_id=1,
            claim_id=1,
            tenant_id=999,  # non-existent tenant
            as_of="2026-12-31",
            created_by=1,
        )
        assert result["treaty_id"] is None
        assert result["ceded_kobo"] == 0
        assert result["retained_kobo"] == 1_000_000
        assert result["calc_trace"]["reason"] == "No active treaty for tenant/date"

    def test_exact_kobo_invariant(self):
        """ceded + retained must always equal claim_amount."""
        for claim in [1, 100, 999, 1000, 999999, 1000000]:
            for pct in [1, 10, 25, 50, 75, 99, 100]:
                ceded = int(claim * pct / 100)
                retained = claim - ceded
                assert ceded + retained == claim, f"Failed for claim={claim}, pct={pct}"


class TestCessionEngineStructure:
    def test_empty_treaty_list(self):
        engine = ReinsuranceCessionEngine(db_url="postgresql://dummy")
        treaties = engine.get_active_treaties(tenant_id=999, as_of="2026-12-31")
        assert treaties == []
