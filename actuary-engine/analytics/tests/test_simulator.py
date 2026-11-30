"""Product simulator tests (W5-D, 2026-11-30).

The MC kernel is exercised through the documented HTTP batch boundary
with an httpx.MockTransport wire double (the repo's permitted boundary
convention - kernel numerics are golden-pinned Rust-side; these tests pin
the simulator's derivations, labelling, validation, and persistence).
The life archetype runs the REAL deterministic profit-test engine.
"""

import httpx
import pytest

from actuary_analytics.capital.client import PricingServiceBatchClient
from actuary_analytics.nigeria.mortality import assured_lives_proxy
from actuary_analytics.simulator import (
    SIMULATION_LABELS,
    GiProductSpec,
    InMemorySimRunStore,
    LifeProductSpec,
    SimulationCapabilityError,
    SimulationSpecError,
    loss_ratio_percentile,
    persist_simulation,
    run_product_simulation,
    simulate_gi_product,
    simulate_life_product,
)

from .conftest import load_golden

GOLDEN = load_golden("simulator_golden.json")

KERNEL_BODY = GOLDEN["kernel_body"]


def _client(body=None):
    body = body or KERNEL_BODY

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=body)

    return PricingServiceBatchClient(
        "http://pricing:7080", transport=httpx.MockTransport(handler), max_retries=0
    )


def _gi_spec(**overrides):
    s = GOLDEN["spec"]
    kw = dict(
        line=s["line"],
        freq_dist="poisson",
        freq_params={"lambda": 120.0},
        sev_dist="gamma",
        sev_params={"shape": 3.0, "scale": 80000.0},
        annual_premium_kobo=s["annual_premium_kobo"],
        expense_ratio=s["expense_ratio"],
        commission_ratio=s["commission_ratio"],
        target_loss_ratio=s["target_loss_ratio"],
        paid_development_pattern=tuple(s["paid_development_pattern"]),
        n_paths=s["n_paths"],
        seed=s["seed"],
    )
    kw.update(overrides)
    return GiProductSpec(**kw)


class TestGiSimulation:
    def test_golden_derivations(self):
        res = simulate_gi_product(_gi_spec(), backend=_client())
        exp = GOLDEN["expected"]
        pa = res["premiumAdequacy"]
        assert pa["expected_loss_ratio"] == pytest.approx(exp["expected_loss_ratio"])
        assert pa["combined_ratio"] == pytest.approx(exp["combined_ratio"])
        assert pa["verdict"] == exp["verdict"]
        assert pa["expense_kobo"] == exp["expense_kobo"]
        assert pa["commission_kobo"] == exp["commission_kobo"]
        ci = res["capitalImpact"]
        assert ci["tvar_99_minus_mean_naira"] == pytest.approx(exp["tvar_99_minus_mean_naira"])
        assert ci["tvar_99_to_premium"] == pytest.approx(exp["tvar_99_to_premium"])
        assert res["reserveTrajectory"] == exp["reserve_trajectory"]

    def test_uses_real_backend_boundary(self):
        res = simulate_gi_product(_gi_spec(), backend=_client())
        assert res["kernel"] == {"backend": "http_batch", "n_paths": 100_000, "seed": 20261130}

    def test_verdict_bands(self):
        res = simulate_gi_product(_gi_spec(target_loss_ratio=0.59), backend=_client())
        assert res["premiumAdequacy"]["verdict"] == "marginal_on_modelled_mean"
        res = simulate_gi_product(_gi_spec(target_loss_ratio=0.50), backend=_client())
        assert res["premiumAdequacy"]["verdict"] == "inadequate_on_modelled_mean"

    def test_no_reserve_trajectory_without_pattern(self):
        res = simulate_gi_product(_gi_spec(paid_development_pattern=None), backend=_client())
        assert res["reserveTrajectory"] is None  # honest omission, not a fabric

    def test_simulation_labels_everywhere(self):
        res = simulate_gi_product(_gi_spec(), backend=_client())
        assert res["labels"] == SIMULATION_LABELS
        assert res["labels"]["simulation"] is True
        assert res["labels"]["filedRates"] is False
        assert "SIMULATION OUTPUT" in res["disclaimer"]
        # No field exists that could masquerade as a filed rate.
        assert "rateVersion" not in res and "naicomFilingRef" not in res

    def test_loss_ratio_percentile_raises_with_ticket(self):
        with pytest.raises(SimulationCapabilityError) as exc:
            loss_ratio_percentile(0.99)
        assert "ACT-SIM-DIST-001" in str(exc.value)
        assert "2026-11-30" in str(exc.value)


class TestGiSpecValidation:
    @pytest.mark.parametrize(
        "override",
        [
            {"freq_dist": "normal"},
            {"sev_dist": "pareto"},
            {"annual_premium_kobo": 0},
            {"expense_ratio": 1.2},
            {"target_loss_ratio": -0.1},
            {"paid_development_pattern": (0.5, 0.4)},
            {"paid_development_pattern": (0.5, 0.9)},
            {"n_paths": 10},
        ],
    )
    def test_invalid_specs_fail_closed(self, override):
        with pytest.raises(SimulationSpecError):
            simulate_gi_product(_gi_spec(**override), backend=_client())


class TestLifeSimulation:
    def _spec(self):
        basis = assured_lives_proxy(
            2023, "both", 0.85,
            "Simulator test selection factor, documented for the receipt.",
        )
        return LifeProductSpec(
            line="term_life",
            basis=basis,
            entry_age=35,
            term_years=20,
            sum_assured_kobo=50_000_000_00,  # NGN 50m in kobo
            annual_premium_kobo=350_000_00,  # NGN 350k in kobo
            per_policy_expense_kobo=15_000_00,
            premium_expense_rate=0.10,
            discount_rates=tuple([0.15] * 20),
        )

    def test_profit_test_real_engine(self):
        res = simulate_life_product(self._spec())
        assert res["simType"] == "term_life_profit_test_what_if"
        r = res["result"]
        # Hand-checkable anchor: PV premiums = sum(350000 * t_p_35 * v^t)
        # computed independently here from the same basis.
        basis = assured_lives_proxy(
            2023, "both", 0.85,
            "Simulator test selection factor, documented for the receipt.",
        )
        i0 = basis.ages.index(35)
        import numpy as np

        surv = np.cumprod([1 - basis.qx[i0 + t] for t in range(20)])
        v = 1.0 / np.cumprod([1.15] * 20)
        # profit_test engine semantics: premium in year t is weighted by
        # the in-force probability at the START of year t (surv_{t-1}).
        in_force = np.concatenate(([1.0], surv[:-1]))
        pv_prem = float(np.sum(350_000_00 * in_force * v))
        assert r["pv_premiums_kobo"] == round(pv_prem)
        assert isinstance(r["pv_profits_kobo"], int)
        assert res["labels"]["simulation"] is True
        assert res["basis"]["official"] is False
        assert "zero end-of-year reserves" in res["reserveAssumption"]

    def test_spec_validation(self):
        spec = self._spec()
        with pytest.raises(SimulationSpecError):
            simulate_life_product(
                LifeProductSpec(**{**spec.__dict__, "discount_rates": (0.15,)})
            )
        with pytest.raises(SimulationSpecError):
            simulate_life_product(LifeProductSpec(**{**spec.__dict__, "term_years": 0}))


class TestPersistence:
    def test_persist_round_trip_with_labels(self):
        store = InMemorySimRunStore()
        res = simulate_gi_product(_gi_spec(), backend=_client())
        rid = persist_simulation(
            store, res, spec=GOLDEN["spec"], product_line="motor", as_of="2026-11-30"
        )
        row = store.get_sim_run(rid)
        assert row["sim_type"] == "gi_freqsev_what_if"
        assert row["labels"]["simulation"] is True
        assert row["status"] == "completed"
        assert row["n_paths"] == 100_000 and row["seed"] == 20261130

    def test_persist_rejects_unlabelled_result(self):
        store = InMemorySimRunStore()
        with pytest.raises(ValueError):
            persist_simulation(
                store,
                {"simType": "gi_freqsev_what_if"},  # no labels -> labelling bug
                spec={},
                product_line="motor",
                as_of="2026-11-30",
            )

    def test_dispatch(self):
        res = run_product_simulation(_gi_spec(), backend=_client())
        assert res["simType"] == "gi_freqsev_what_if"
        with pytest.raises(SimulationSpecError):
            run_product_simulation(object())  # type: ignore[arg-type]
