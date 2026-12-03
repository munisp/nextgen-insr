"""CBN/NGN discount curve tests (W5-D, 2026-11-30).

Pins the fail-closed gates (missing/malformed/stale/wrong-currency) and
the golden discount/zero outputs of the vendored FGN snapshot
(tests/data/ngn_curve_golden.json; receipt inside).

2026-12-03 (W30, PR #420): NSS goldens are pinned to
OPENBLAS_CORETYPE=HASWELL (set in actuary-engine-ci.yml python job) —
unpinned OpenBLAS picks different kernels per runner CPU and the
least_squares fit drifts ~1.3e-7, breaking the rel=1e-9 goldens. Run
locally with OPENBLAS_CORETYPE=HASWELL to reproduce CI.
"""

import copy
import datetime
import json

import pytest

from actuary_analytics.curves.ngn import (
    DATA_DIR,
    CurveConfigError,
    CurveMissingError,
    StaleCurveError,
    build_ngn_curve,
    load_ngn_curve,
    load_vendored_snapshot,
)

from .conftest import load_golden

GOLDEN = load_golden("ngn_curve_golden.json")
SNAPSHOT = DATA_DIR / "fgn_snapshot_2026-11-30.json"
AS_OF = datetime.date(2026, 11, 30)


def _doc(**overrides):
    with open(SNAPSHOT, encoding="utf-8") as fh:
        doc = json.load(fh)
    doc.update(overrides)
    return doc


class TestVendoredSnapshot:
    def test_loads_and_labels(self):
        curve = load_vendored_snapshot(as_of=AS_OF)
        assert curve.curve_code == "FGN-NGN-BENCHMARK"
        assert curve.version == "2026-11-30.v1"
        assert curve.method == "loglinear"
        assert len(curve.points) == 6
        derived = [p for p in curve.points if p.derived]
        assert len(derived) == 1 and derived[0].tenor_years == 2.0
        assert curve.provenance["compiledOn"] == "2026-11-30"

    def test_loglinear_golden(self):
        curve = load_vendored_snapshot(as_of=AS_OF)
        for t_s, expected in GOLDEN["loglinear_discount"].items():
            assert curve.discount(float(t_s)) == pytest.approx(expected, rel=1e-12)
        for t_s, expected in GOLDEN["loglinear_zero"].items():
            assert curve.zero(float(t_s)) == pytest.approx(expected, rel=1e-12)

    def test_short_end_matches_cbn_auction(self):
        # d(1y) on the 364-day point: r = ln(1+0.166) -> d = exp(-r*1).
        curve = load_vendored_snapshot(as_of=AS_OF)
        import math

        assert curve.zero(1.0) == pytest.approx(math.log1p(0.1660), rel=1e-12)
        assert curve.discount(1.0) == pytest.approx(1.0 / 1.1660, rel=1e-12)

    def test_nss_method_golden(self):
        doc = _doc(method="nss")
        curve = build_ngn_curve(doc, as_of=AS_OF)
        for t_s, expected in GOLDEN["nss_zero"].items():
            assert curve.zero(float(t_s)) == pytest.approx(expected, rel=1e-9)
        params = GOLDEN["nss_params"]
        assert curve.curve.beta0 == pytest.approx(params["beta0"], rel=1e-9)

    def test_nss_requires_six_points(self):
        doc = _doc(method="nss", points=_doc()["points"][:4])
        with pytest.raises(CurveConfigError):
            build_ngn_curve(doc, as_of=AS_OF)


class TestFailClosed:
    def test_missing_file(self, tmp_path):
        with pytest.raises(CurveMissingError):
            load_ngn_curve(tmp_path / "nope.json", as_of=AS_OF)

    def test_missing_required_key(self):
        doc = _doc()
        del doc["asOf"]
        with pytest.raises(CurveMissingError):
            build_ngn_curve(doc, as_of=AS_OF)

    def test_wrong_currency(self):
        with pytest.raises(CurveConfigError):
            build_ngn_curve(_doc(currency="USD"), as_of=AS_OF)

    def test_stale_curve(self):
        with pytest.raises(StaleCurveError):
            build_ngn_curve(_doc(), as_of=datetime.date(2027, 6, 1))

    def test_single_stale_point_rejected(self):
        doc = _doc()
        doc["points"][4]["observedAt"] = "2026-01-01"  # 5Y point stale
        with pytest.raises(StaleCurveError):
            build_ngn_curve(doc, as_of=AS_OF)

    def test_bad_tenor_order(self):
        doc = _doc()
        doc["points"] = [doc["points"][1], doc["points"][0]] + doc["points"][2:]
        with pytest.raises(CurveConfigError):
            build_ngn_curve(doc, as_of=AS_OF)

    def test_insane_yield_rejected(self):
        doc = _doc()
        doc["points"][0]["yieldPct"] = 250.0
        with pytest.raises(CurveConfigError):
            build_ngn_curve(doc, as_of=AS_OF)

    def test_unknown_method(self):
        with pytest.raises(CurveConfigError):
            build_ngn_curve(_doc(method="smith-wilson"), as_of=AS_OF)

    def test_malformed_json(self, tmp_path):
        p = tmp_path / "bad.json"
        p.write_text("{not json")
        with pytest.raises(CurveConfigError):
            load_ngn_curve(p, as_of=AS_OF)


class TestConsumerShape:
    def test_discount_vector_for_bel(self):
        curve = load_vendored_snapshot(as_of=AS_OF)
        v = curve.discount_vector(5)
        assert len(v) == 5
        assert all(0.0 < d < 1.0 for d in v)
        assert v[0] == pytest.approx(curve.discount(1.0), rel=1e-15)
        assert all(b < a for a, b in zip(v, v[1:]))  # decreasing in t

    def test_discount_vector_rejects_zero(self):
        curve = load_vendored_snapshot(as_of=AS_OF)
        with pytest.raises(ValueError):
            curve.discount_vector(0)


class TestCurvePersistence:
    def test_snapshot_round_trip(self):
        from actuary_analytics.curves.persistence import (
            InMemoryCurveStore,
            persist_snapshot,
        )

        store = InMemoryCurveStore()
        curve = load_vendored_snapshot(as_of=AS_OF)
        sid = persist_snapshot(store, curve)
        row = store.get_snapshot(sid)
        assert row["curve_code"] == "FGN-NGN-BENCHMARK"
        assert row["currency"] == "NGN"
        assert row["version"] == "2026-11-30.v1"
        assert row["method"] == "loglinear"
        assert len(row["points"]) == 6
        assert row["points"][0]["source"].startswith("CBN NT-bills")
        assert row["provenance"]["compiledOn"] == "2026-11-30"

    def test_missing_snapshot_raises(self):
        from actuary_analytics.curves.persistence import InMemoryCurveStore

        with pytest.raises(KeyError):
            InMemoryCurveStore().get_snapshot(999)
