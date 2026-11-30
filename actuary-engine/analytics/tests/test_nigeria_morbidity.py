"""Nigeria morbidity module tests (W5-D, 2026-11-30).

Pins the WHO-published incidence anchors and, most importantly, the
fail-closed honesty: age-graded morbidity / CI incidence raise typed,
ticketed errors instead of returning fabricated tables.
"""

import pytest

from actuary_analytics.nigeria.morbidity import (
    TICKET_AGE_GRADED_MORBIDITY,
    MorbidityDataError,
    NoPublishedMorbidityTableError,
    age_graded_morbidity_table,
    anchor_as_basis,
    critical_illness_incidence,
    load_incidence_anchors,
)


class TestPublishedAnchors:
    def test_anchors_load_with_provenance(self):
        anchors = load_incidence_anchors()
        codes = {a.indicator_code for a in anchors}
        assert codes == {"MDG_0000000020", "MALARIA_EST_INCIDENCE"}
        for a in anchors:
            assert a.api.startswith("https://ghoapi.azureedge.net/api/")
            assert a.values_by_year, "anchor with no data is a fabricated anchor"

    def test_tb_anchor_matches_who_published(self):
        # WHO GHO MDG_0000000020, Nigeria: 219 per 100k per year for the
        # 2023-2025 estimates (vendored 2026-11-30).
        anchors = {a.indicator_code: a for a in load_incidence_anchors()}
        tb = anchors["MDG_0000000020"]
        year, value = tb.latest()
        assert year == 2025
        assert value == pytest.approx(219.0)
        assert tb.unit == "per_100k_per_year"

    def test_malaria_anchor_matches_who_published(self):
        # WHO GHO MALARIA_EST_INCIDENCE, Nigeria 2024: ~294.25 per 1000
        # at risk (vendored 2026-11-30).
        anchors = {a.indicator_code: a for a in load_incidence_anchors()}
        mal = anchors["MALARIA_EST_INCIDENCE"]
        year, value = mal.latest()
        assert year == 2024
        assert value == pytest.approx(294.251794, abs=1e-9)
        assert mal.unit == "per_1000_per_year"

    def test_anchor_as_basis_labels(self):
        basis = anchor_as_basis("MDG_0000000020")
        assert basis.official is False
        assert basis.kind == "population_incidence_anchor"
        assert "NOT an insured morbidity table" in basis.disclaimer
        assert "retrieved 2026-11-30" in basis.source

    def test_unknown_indicator_fails_closed(self):
        with pytest.raises(MorbidityDataError):
            anchor_as_basis("INVENTED_000001")


class TestFailClosedHonesty:
    def test_age_graded_table_raises_with_ticket(self):
        with pytest.raises(NoPublishedMorbidityTableError) as exc:
            age_graded_morbidity_table()
        assert TICKET_AGE_GRADED_MORBIDITY.split(" ")[0] in str(exc.value)

    def test_critical_illness_raises_with_ticket(self):
        with pytest.raises(NoPublishedMorbidityTableError) as exc:
            critical_illness_incidence()
        assert "ticket" in str(exc.value)
        assert "ACT-NG-MORBIDITY-001" in str(exc.value)

    def test_ticket_is_dated(self):
        assert "2026-11-30" in TICKET_AGE_GRADED_MORBIDITY
