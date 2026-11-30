"""test_capital_run.py — W5-A item 4 (2026-11-30): the act_capital_runs
writer. Backend is the repo-convention in-memory wire-double (deterministic,
documented — same pattern as registry.py's MinIO double); the PG SQL path
is covered by the shipped DDL contract (0096) and CI's integration harness.
"""
from __future__ import annotations

import pytest

from actuary_analytics.jobs.capital_run import (
    InMemoryCapitalRunStore,
    run_monthly_capital,
    spec_from_artefact,
)


class _FakeBackend:
    """Deterministic backend double (repo test convention): returns the
    documented wire shape without simulation math — the REAL kernel path is
    golden-tested in capital/backend's own tests."""

    def montecarlo_aggregate(self, wire_lines, corr, n_paths, seed):
        assert seed == 20261130  # pinned seed reaches the backend
        assert len(wire_lines) >= 1
        return (1_000_000.0, 1_200_000.0, 500_000.0, [300_000.0] * len(wire_lines))


MOTOR_ARTEFACT = {
    "frequency": {"family": "poisson", "link": "log", "coefficients": {"intercept": -2.92}},
    "severity": {"family": "gamma", "link": "log", "coefficients": {"intercept": 11.2}},
}
BROKEN_ARTEFACT = {"frequency": {"family": "poisson", "coefficients": {"intercept": -1.0}}}


class TestSpecDerivation:
    def test_motor_spec_derived(self):
        spec = spec_from_artefact("motor", MOTOR_ARTEFACT)
        assert spec is not None
        assert spec.freq_dist == "poisson"
        assert spec.freq_params["lambda"] == pytest.approx(0.0538, rel=0.01)
        assert spec.sev_dist == "gamma"
        assert spec.sev_params["scale"] > 0

    def test_missing_severity_skips_loudly(self):
        assert spec_from_artefact("broken", BROKEN_ARTEFACT) is None


class TestRunPersists:
    def test_internal_ec_row_written_draft(self):
        store = InMemoryCapitalRunStore()
        results = run_monthly_capital(
            {"motor": MOTOR_ARTEFACT}, "2026-11", store, backend=_FakeBackend()
        )
        assert len(results) == 1
        run = store.runs[results[0].run_id]
        assert run["model"] == "internal_ec"
        assert run["var_995"] == 1_000_000.0
        assert run["tvar_99"] == 1_200_000.0
        assert run["status"] == "draft"  # approval is the human gate
        assert run["per_line"]["seed"] == 20261130

    def test_no_usable_artefacts_fail_closed(self):
        store = InMemoryCapitalRunStore()
        with pytest.raises(Exception, match="no usable approved artefacts"):
            run_monthly_capital({"broken": BROKEN_ARTEFACT}, "2026-11", store, backend=_FakeBackend())
        assert store.runs == {}  # nothing persisted

    def test_rbc_only_with_configured_factors(self):
        store = InMemoryCapitalRunStore()
        results = run_monthly_capital(
            {"motor": MOTOR_ARTEFACT},
            "2026-11",
            store,
            backend=_FakeBackend(),
            rbc_factors={"motor": 0.35},
        )
        assert [r.model for r in results] == ["internal_ec", "naicom_rbc"]
        rbc = store.runs[results[1].run_id]
        assert rbc["rbc_required"] > 0
        assert rbc["per_line"]["factors"] == {"motor": 0.35}
