"""Nigeria mortality module tests (W5-D, 2026-11-30).

Pins the WHO-published band anchors, the documented graduation, the
e0 cross-check against WHO-published life expectancy, and the
honest-labelling guarantees (official=False everywhere; adapted proxies
say they are adapted proxies). Golden receipt:
tests/data/nigeria_mortality_golden.json.
"""

import numpy as np
import pytest

from actuary_analytics.nigeria.mortality import (
    AVAILABLE_SEXES,
    AVAILABLE_YEARS,
    GRADUATION_METHOD,
    MAX_AGE,
    NigerianMortalityError,
    assured_lives_proxy,
    graduated_basis,
    graduate_to_single_ages,
    life_expectancy_at_birth,
    load_who_nqx,
)

from .conftest import load_golden

GOLDEN = load_golden("nigeria_mortality_golden.json")


class TestPublishedBands:
    """The vendored WHO extracts load verbatim and fail closed otherwise."""

    def test_vintages_and_sexes_complete(self):
        for year in AVAILABLE_YEARS:
            for sex in AVAILABLE_SEXES:
                table = load_who_nqx(year, sex)
                assert len(table.bands) == 19  # WHO abridged: 0,1-4,5-9..80-84,85+
                assert table.is_population_mortality is True

    def test_band_anchors_match_who_published_values(self):
        # WHO GHO LIFE_0000000030, Nigeria 2023, both sexes - spot anchors
        # checked against the API response at vendor time (2026-11-30).
        table = load_who_nqx(2023, "both")
        anchors = {b.age_start: b.nqx for b in table.bands}
        # Exact values as returned by the WHO GHO API (vendored verbatim).
        assert anchors[0] == pytest.approx(0.069803834, abs=1e-12)
        assert anchors[30] == pytest.approx(0.01002743, abs=1e-12)
        assert anchors[60] == pytest.approx(0.088004647, abs=1e-12)
        assert anchors[80] == pytest.approx(0.48028753, abs=1e-12)
        terminal = [b for b in table.bands if b.age_end_exclusive is None]
        assert len(terminal) == 1 and terminal[0].age_start == 85
        assert terminal[0].nqx == 1.0  # open band by construction

    def test_provenance_attached(self):
        table = load_who_nqx(2023, "male")
        prov = table.provenance
        assert prov["publisher"].startswith("World Health Organization")
        assert prov["indicatorCode"] == "LIFE_0000000030"
        assert prov["retrievedOn"] == "2026-11-30"
        assert "ghoapi.azureedge.net" in prov["api"]

    def test_unknown_vintage_fails_closed(self):
        with pytest.raises(NigerianMortalityError):
            load_who_nqx(2015)  # not vendored - nothing is interpolated

    def test_unknown_sex_fails_closed(self):
        with pytest.raises(NigerianMortalityError):
            load_who_nqx(2023, "other")


class TestGraduation:
    def test_band_anchor_identity(self):
        # Graduated single-year q inside a band = 1-(1-nqx)**(1/n).
        table = load_who_nqx(2023, "both")
        ages, qx = graduate_to_single_ages(table)
        nqx_30 = GOLDEN["band_anchor_check"]["age30_band_nqx"]
        n = GOLDEN["band_anchor_check"]["band_width"]
        assert qx[30] == pytest.approx(1.0 - (1.0 - nqx_30) ** (1.0 / n), rel=1e-12)
        assert qx[34] == qx[30]  # constant force within band

    def test_golden_qx_samples(self):
        table = load_who_nqx(2023, "both")
        ages, qx = graduate_to_single_ages(table)
        for age_s, expected in GOLDEN["qx_2023_both_samples"].items():
            # Golden stores round(v, 10); pin the same rounding exactly.
            assert round(qx[int(age_s)], 10) == expected

    def test_terminal_age_enforced(self):
        ages, qx = graduate_to_single_ages(load_who_nqx(2023, "both"))
        assert ages[-1] == MAX_AGE == 100
        assert qx[-1] == 1.0

    def test_grid_is_plausible(self):
        # Sane mortality shape: q dips to a minimum in childhood/young
        # adulthood then rises with age (accident hump tolerated but no
        # inversions at older ages).
        ages, qx = graduate_to_single_ages(load_who_nqx(2023, "both"))
        assert min(qx[5:]) == pytest.approx(min(qx[5:25]))  # minimum in 5-24
        for a in range(40, 99):
            assert qx[a + 1] >= qx[a] * 0.95  # broadly increasing at old ages
        assert all(0.0 < q <= 1.0 for q in qx)

    def test_e0_cross_check_vs_who_published(self):
        """The graduated grid's discrete e0 must sit within the documented
        tolerance of WHO's OWN published e0 (WHOSIS_000001) - a real
        external cross-check of the derivation, with headroom for the
        documented approximations."""
        tol = GOLDEN["e0_tolerance_years"]
        for key, published in GOLDEN["who_published_e0"].items():
            year, sex = key.split("_")
            ages, qx = graduate_to_single_ages(load_who_nqx(int(year), sex))
            e0 = life_expectancy_at_birth(ages, qx)
            assert e0 == pytest.approx(GOLDEN["e0_graduated"][key], rel=1e-9)
            assert abs(e0 - published) <= tol

    def test_survival_curve_golden(self):
        basis = graduated_basis(2023, "both")
        surv = basis.survival_curve(30)
        expected = GOLDEN["survival_from_30_2023_both"]
        for t, v in expected.items():
            assert float(surv[int(t) - 1]) == pytest.approx(v, rel=1e-12)


class TestHonestLabelling:
    def test_graduated_basis_never_official(self):
        for year in AVAILABLE_YEARS:
            basis = graduated_basis(year, "both")
            assert basis.official is False
            assert basis.status == "derived_population_reference"
            assert "NOT an assured-lives table" in basis.name

    def test_proxy_is_labelled_adapted_proxy(self):
        basis = assured_lives_proxy(
            2023, "both", 0.85,
            "Illustrative selection factor for what-if simulation only; not "
            "calibrated to Nigerian insured experience.",
        )
        assert basis.official is False
        assert basis.status == "adapted_proxy_not_official"
        assert "ADAPTED PROXY" in basis.name
        assert "NOT a published" in basis.name
        assert "selection factor" in basis.source
        assert basis.basis == "ADAPTED_PROXY_WHO_POPULATION"

    def test_proxy_math_and_golden(self):
        basis = assured_lives_proxy(
            2023, "both", 0.85,
            "Golden test selection factor, documented for the test receipt.",
        )
        pop = graduated_basis(2023, "both")
        for age in (30, 60, 85):
            i = pop.ages.index(age)
            assert basis.qx[i] == pytest.approx(pop.qx[i] * 0.85, abs=1e-10)
            assert basis.qx[i] == pytest.approx(
                GOLDEN["proxy_085_qx_samples"][str(age)], abs=1e-10
            )

    def test_proxy_requires_explicit_factor_and_rationale(self):
        with pytest.raises(NigerianMortalityError):
            assured_lives_proxy(2023, "both", 0.85, "too short")
        with pytest.raises(NigerianMortalityError):
            assured_lives_proxy(
                2023, "both", 0.0,
                "Zero selection is rejected by the sane bound check here.",
            )
        with pytest.raises(NigerianMortalityError):
            assured_lives_proxy(
                2023, "both", 2.5,
                "Out-of-bound selection is rejected by the sane bound check.",
            )

    def test_graduation_method_documented(self):
        assert "constant force" in GRADUATION_METHOD
        assert "Gompertz" in GRADUATION_METHOD
