"""IFRS 17 measurement scaffolding tests (W5-D, 2026-11-30).

Golden: tests/data/ifrs17_golden.json (hand-checkable receipt inside).
BEL arithmetic is additionally verified against an independent
by-hand discounting loop; capability boundaries raise typed tickets.
"""

import math

import pytest

from actuary_analytics.ifrs17 import (
    KERNEL_RA_CONFIDENCE,
    ContractGroupCashflows,
    Ifrs17CapabilityError,
    Ifrs17InputError,
    InMemoryIfrs17Store,
    RaConfig,
    csm_rollforward,
    measure_gmm,
    oci_disaggregation,
    paa_measurement,
    persist_measurement,
    reinsurance_held_measurement,
    vfa_measurement,
)
from actuary_analytics.ifrs17.measurement import TICKETS
from actuary_analytics.yieldcurve.curve import ZeroBootstrap

from .conftest import load_golden

GOLDEN = load_golden("ifrs17_golden.json")


def _curve():
    return ZeroBootstrap(
        tuple(GOLDEN["curve"]["tenors"]), tuple(GOLDEN["curve"]["zeros"])
    )


def _group():
    g = GOLDEN["group"]
    return ContractGroupCashflows(
        group_code="NG-MOTOR-2026Q4",
        as_of="2026-11-30",
        premiums_in=tuple(g["premiums_in"]),
        claims_out=tuple(g["claims_out"]),
        expenses_out=tuple(g["expenses_out"]),
        coverage_units=tuple(g["coverage_units"]),
        acquisition_costs=g["acquisition_costs"],
    )


class TestGmmMeasurement:
    def test_golden(self):
        m = measure_gmm(_group(), _curve(), RaConfig(method="margin_on_bel", margin_pct=0.06))
        exp = GOLDEN["expected"]
        assert m.bel_outflows == pytest.approx(exp["bel_outflows"], rel=1e-12)
        assert m.bel_inflows == pytest.approx(exp["bel_inflows"], rel=1e-12)
        assert m.bel == pytest.approx(exp["bel"], rel=1e-12)
        assert m.ra == pytest.approx(exp["ra"], rel=1e-12)
        assert m.csm_initial == pytest.approx(exp["csm_initial"], rel=1e-12)
        assert m.onerous is False and m.loss_component == 0.0

    def test_bel_by_hand(self):
        """Independent verification: BEL = sum(df*(claims+expenses)) + acq
        - sum(df*premiums) with log-linear interpolated discounts."""
        g = GOLDEN["group"]
        tenors, zeros = GOLDEN["curve"]["tenors"], GOLDEN["curve"]["zeros"]
        y = [t * z for t, z in zip(tenors, zeros)]

        def df(t):
            # ZeroBootstrap: log-linear interp, flat-forward extrapolation
            if t <= tenors[0]:
                return math.exp(-y[0] / tenors[0] * t)
            if t >= tenors[-1]:
                return math.exp(-y[-1] / tenors[-1] * t)
            for i in range(len(tenors) - 1):
                if tenors[i] <= t <= tenors[i + 1]:
                    w = (t - tenors[i]) / (tenors[i + 1] - tenors[i])
                    return math.exp(-(y[i] + w * (y[i + 1] - y[i])))
            raise AssertionError

        bel_out = sum(df(t) * (600.0 + 100.0) for t in range(1, 6)) + 250.0
        bel_in = sum(df(t) * 1000.0 for t in range(1, 6))
        m = measure_gmm(_group(), _curve(), RaConfig(method="margin_on_bel", margin_pct=0.06))
        assert m.bel_outflows == pytest.approx(bel_out, rel=1e-12)
        assert m.bel_inflows == pytest.approx(bel_in, rel=1e-12)
        assert m.bel == pytest.approx(bel_out - bel_in, rel=1e-12)
        assert m.ra == pytest.approx(0.06 * bel_out, rel=1e-12)
        # CSM = max(0, -(BEL+RA)) - no day-1 gain
        assert m.csm_initial == pytest.approx(max(0.0, -(m.bel + m.ra)), rel=1e-12)

    def test_onerous_golden(self):
        oc = GOLDEN["onerous_case"]
        g = oc["group"]
        grp = ContractGroupCashflows(
            group_code="NG-HEALTH-ON",
            as_of="2026-11-30",
            premiums_in=tuple(g["premiums_in"]),
            claims_out=tuple(g["claims_out"]),
            expenses_out=tuple(g["expenses_out"]),
            coverage_units=tuple(g["coverage_units"]),
            acquisition_costs=g["acquisition_costs"],
        )
        m = measure_gmm(grp, _curve(), RaConfig(method="margin_on_bel", margin_pct=0.06))
        exp = oc["expected"]
        assert m.onerous is True
        assert m.csm_initial == 0.0
        assert m.loss_component == pytest.approx(exp["loss_component"], rel=1e-12)
        assert m.loss_component == pytest.approx(m.bel + m.ra, rel=1e-12)

    def test_kernel_ra_uses_real_quantile(self):
        class _KernelResult:  # marshalling double at the documented boundary
            var_995 = 4.2e7
            mean = 2.9e7

        m = measure_gmm(
            _group(), _curve(),
            RaConfig(method="kernel_percentile", confidence=0.995),
            kernel_result=_KernelResult(),
        )
        assert m.ra == pytest.approx(4.2e7 - 2.9e7)
        assert m.ra_confidence_disclosed == KERNEL_RA_CONFIDENCE == 0.995
        assert "VaR99.5" in m.ra_technique

    def test_kernel_ra_other_confidence_raises_ticket(self):
        with pytest.raises(Ifrs17CapabilityError) as exc:
            measure_gmm(
                _group(), _curve(),
                RaConfig(method="kernel_percentile", confidence=0.75),
                kernel_result=object(),
            )
        assert "ACT-IFRS17-RA-CL" in str(exc.value)
        assert "F4/F5 lifelib" in str(exc.value)

    def test_kernel_ra_requires_result(self):
        with pytest.raises(Ifrs17InputError):
            measure_gmm(
                _group(), _curve(),
                RaConfig(method="kernel_percentile", confidence=0.995),
            )

    def test_margin_technique_disclosed(self):
        m = measure_gmm(_group(), _curve(), RaConfig(method="margin_on_bel", margin_pct=0.06))
        assert "explicit margin-on-BEL" in m.ra_technique
        assert "0.0600" in m.ra_technique
        assert m.ra_confidence_disclosed is None  # honestly not a CL derivation


class TestCsmRollforward:
    def test_golden_schedule(self):
        exp = GOLDEN["expected"]["schedule"]
        sched = csm_rollforward(
            GOLDEN["expected"]["csm_initial"], GOLDEN["group"]["coverage_units"], _curve()
        )
        assert len(sched) == 5
        for got, want in zip(sched, exp):
            for k in ("opening", "interest_accreted", "release", "closing"):
                assert got[k] == pytest.approx(want[k], abs=1e-6)
        assert sched[-1]["closing"] == pytest.approx(0.0, abs=1e-6)

    def test_release_proportions(self):
        sched = csm_rollforward(1000.0, [100.0, 80.0, 60.0, 40.0, 20.0], _curve())
        # First release share = cu_1 / sum(cu) = 100/300
        assert sched[0]["coverage_unit_share"] == pytest.approx(100.0 / 300.0)
        # Interest accreted = opening * (exp(zero(1)) - 1)
        assert sched[0]["interest_accreted"] == pytest.approx(
            1000.0 * (math.exp(0.10) - 1.0), rel=1e-6
        )

    def test_zero_csm_stays_zero(self):
        sched = csm_rollforward(0.0, [10.0, 10.0], _curve())
        assert all(s["release"] == 0.0 and s["closing"] == 0.0 for s in sched)


class TestCapabilityBoundaries:
    @pytest.mark.parametrize(
        "fn,key",
        [
            (paa_measurement, "paa"),
            (vfa_measurement, "vfa"),
            (reinsurance_held_measurement, "reinsurance_held"),
            (oci_disaggregation, "oci"),
        ],
    )
    def test_out_of_scope_raises_ticket(self, fn, key):
        with pytest.raises(Ifrs17CapabilityError) as exc:
            fn()
        assert TICKETS[key].split(" ")[0] in str(exc.value)
        assert "2026-11-30" in str(exc.value)
        assert "F4/F5 lifelib" in str(exc.value)


class TestInputValidation:
    @pytest.mark.parametrize(
        "override",
        [
            {"premiums_in": (1000.0,)},
            {"claims_out": (-1.0,) * 5},
            {"coverage_units": (100.0, 0.0, 60.0, 40.0, 20.0)},
            {"acquisition_costs": -5.0},
        ],
    )
    def test_malformed_group_rejected(self, override):
        g = GOLDEN["group"]
        kw = dict(
            group_code="X", as_of="2026-11-30",
            premiums_in=tuple(g["premiums_in"]),
            claims_out=tuple(g["claims_out"]),
            expenses_out=tuple(g["expenses_out"]),
            coverage_units=tuple(g["coverage_units"]),
            acquisition_costs=g["acquisition_costs"],
        )
        kw.update(override)
        with pytest.raises(Ifrs17InputError):
            measure_gmm(
                ContractGroupCashflows(**kw), _curve(),
                RaConfig(method="margin_on_bel", margin_pct=0.06),
            )

    def test_curve_object_required(self):
        with pytest.raises(Ifrs17InputError):
            measure_gmm(
                _group(), 0.07,  # a bare rate is not a curve - fail closed
                RaConfig(method="margin_on_bel", margin_pct=0.06),
            )


class TestPersistence:
    def test_persist_draft_round_trip(self):
        store = InMemoryIfrs17Store()
        m = measure_gmm(_group(), _curve(), RaConfig(method="margin_on_bel", margin_pct=0.06))
        sched = csm_rollforward(m.csm_initial, GOLDEN["group"]["coverage_units"], _curve())
        mid = persist_measurement(
            store, m, csm_schedule=sched,
            curve_code="FGN-NGN-BENCHMARK", curve_version="2026-11-30.v1",
        )
        row = store.get_measurement(mid)
        assert row["status"] == "draft"  # never self-approved
        assert row["bel"] == pytest.approx(m.bel)
        assert row["csm"] == pytest.approx(m.csm_initial)
        assert row["onerous"] is False
        assert row["curve_version"] == "2026-11-30.v1"
        assert len(row["csm_schedule"]) == 5
