"""Product simulator (W5-D, 2026-11-30).

What-if simulation of a hypothetical product against the REAL kernels -
never a re-implementation of them:

* GI frequency/severity book: the seeded Rust Monte-Carlo kernel via
  ``capital.backend.simulate_aggregate`` (PyO3 or the documented HTTP
  batch boundary - the same path the monthly capital run uses). The
  kernel returns mean / VaR99.5 / TVaR99 of the aggregate loss; the
  simulator derives premium-adequacy and capital-impact metrics from
  EXACTLY those outputs and nothing else.
* Term-life book: the deterministic profit-test engine
  (``life.profit_test``) on an explicit mortality basis (e.g. the
  honestly-labelled WHO-graduated Nigeria grid or an adapted proxy).
* Reserve trajectory: deterministic runoff of the modelled mean loss
  through a CALLER-SUPPLIED cumulative paid-development pattern. With no
  pattern supplied the trajectory is omitted - a payment pattern is an
  assumption and is never invented.

SIMULATION LABELLING (hard rule): every result and every persisted record
carries ``labels.simulation == True`` and the SIMULATION_DISCLAIMER.
Simulator output is NEVER a filed rate, a NAICOM filing artefact, or a
production quote; the fields needed to mistake it for one (rateVersion,
naicomFilingRef) deliberately do not exist here.

What the kernels CANNOT tell a product sim today (loud, not stubbed):
* full loss-ratio DISTRIBUTION (percentiles beyond VaR99.5, P(LR > 100%))
  - the MC kernel contract returns mean/VaR99.5/TVaR99 only. Requesting
  them raises ``SimulationCapabilityError`` (ticket ACT-SIM-DIST-001,
  2026-11-30) instead of fabricating a percentile.
* deriving sim specs from fitted GLM artefacts is the monthly capital
  job's documented approximation; this module takes explicit specs.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from ..capital.backend import LineSimSpec, simulate_aggregate
from ..life.mortality import MortalityBasis
from ..life.profit_test import profit_test

SIMULATION_DISCLAIMER = (
    "SIMULATION OUTPUT - what-if analysis against modelled assumptions. "
    "Not a filed rate, not a NAICOM filing artefact, not a production "
    "quote, and not evidence of premium adequacy for regulatory purposes."
)

SIMULATION_LABELS: dict[str, Any] = {
    "simulation": True,
    "filedRates": False,
    "notForFiling": True,
    "official": False,
}

TICKET_LOSS_DISTRIBUTION = "ACT-SIM-DIST-001 (2026-11-30)"

DEFAULT_N_PATHS = 100_000


class SimulationCapabilityError(Exception):
    """The simulator was asked for an output the real kernels cannot
    produce today - raised loudly, never stubbed."""


class SimulationSpecError(Exception):
    """Malformed simulation specification (fail-closed validation)."""


@dataclass(frozen=True)
class GiProductSpec:
    """What-if spec for one GI product/book (aggregate-loss view)."""

    line: str
    freq_dist: str  # poisson | negbin (kernel dist codes)
    freq_params: dict[str, float]
    sev_dist: str  # gamma | lognormal | tweedie
    sev_params: dict[str, float]
    annual_premium_kobo: int  # gross written premium of the hypothetical book
    expense_ratio: float  # fraction of gross premium
    commission_ratio: float  # fraction of gross premium
    target_loss_ratio: float  # adequacy benchmark the user is testing against
    # Optional reserve-runoff assumption (cumulative proportion of ultimate
    # paid by end of development year t, ascending, last == 1.0). When
    # None, no reserve trajectory is reported (honest omission).
    paid_development_pattern: tuple[float, ...] | None = None
    n_paths: int = DEFAULT_N_PATHS
    seed: int = 20261130

    def validate(self) -> None:
        if self.freq_dist not in ("poisson", "negbin"):
            raise SimulationSpecError(f"freq_dist must be poisson|negbin, got {self.freq_dist!r}")
        if self.sev_dist not in ("gamma", "lognormal", "tweedie"):
            raise SimulationSpecError(f"sev_dist must be gamma|lognormal|tweedie, got {self.sev_dist!r}")
        if self.annual_premium_kobo <= 0:
            raise SimulationSpecError("annual_premium_kobo must be > 0")
        for name, v in (("expense_ratio", self.expense_ratio),
                        ("commission_ratio", self.commission_ratio),
                        ("target_loss_ratio", self.target_loss_ratio)):
            if not (0.0 <= v < 1.0):
                raise SimulationSpecError(f"{name} must be in [0, 1), got {v}")
        if self.paid_development_pattern is not None:
            p = self.paid_development_pattern
            if not p or any(x <= 0 for x in p) or any(b < a for a, b in zip(p, p[1:])):
                raise SimulationSpecError(
                    "paid_development_pattern must be positive and non-decreasing"
                )
            if abs(p[-1] - 1.0) > 1e-9:
                raise SimulationSpecError(
                    "paid_development_pattern must end at 1.0 (fully developed)"
                )
        if self.n_paths < 1_000:
            raise SimulationSpecError("n_paths < 1000 is not a meaningful simulation")


@dataclass(frozen=True)
class LifeProductSpec:
    """What-if spec for a term-life product (deterministic profit test)."""

    line: str
    basis: MortalityBasis
    entry_age: int
    term_years: int
    sum_assured_kobo: int
    annual_premium_kobo: int
    per_policy_expense_kobo: int
    premium_expense_rate: float
    discount_rates: tuple[float, ...]  # per-year effective rates, len == term_years

    def validate(self) -> None:
        if self.term_years < 1:
            raise SimulationSpecError("term_years must be >= 1")
        if self.sum_assured_kobo <= 0 or self.annual_premium_kobo <= 0:
            raise SimulationSpecError("sum_assured_kobo and annual_premium_kobo must be > 0")
        if len(self.discount_rates) != self.term_years:
            raise SimulationSpecError(
                "discount_rates must have one entry per policy year "
                f"({self.term_years}), got {len(self.discount_rates)}"
            )
        if not (0.0 <= self.premium_expense_rate < 1.0):
            raise SimulationSpecError("premium_expense_rate must be in [0, 1)")
        max_age = self.entry_age + self.term_years - 1
        if max_age > max(self.basis.ages):
            raise SimulationSpecError(
                f"mortality basis {self.basis.code} ends at age {max(self.basis.ages)} "
                f"but the projection needs age {max_age}"
            )


def _round_kobo(x: float) -> int:
    """Integer kobo, half-away-from-zero - mirrors the Rust kernel's money
    convention (premium.rs) so sim decompositions round like production."""
    import math

    return int(math.floor(x + 0.5) if x >= 0 else math.ceil(x - 0.5))


def _sim_labels() -> dict[str, Any]:
    return dict(SIMULATION_LABELS)


def loss_ratio_percentile(*_args: Any, **_kwargs: Any) -> float:
    """NOT AVAILABLE: the MC kernel contract returns mean/VaR99.5/TVaR99
    only - no loss-ratio distribution percentiles and no P(LR > x).
    Raises with the ticket instead of fabricating a percentile."""
    raise SimulationCapabilityError(
        "loss-ratio distribution percentiles are not available from the "
        "ak_montecarlo_aggregate kernel contract (mean / VaR99.5 / TVaR99 "
        f"only) - ticket {TICKET_LOSS_DISTRIBUTION}. Premium adequacy below "
        "is assessed on the modelled MEAN loss ratio with the tail metrics "
        "reported alongside; never on an invented percentile."
    )


def simulate_gi_product(
    spec: GiProductSpec,
    *,
    backend: Any | None = None,
) -> dict[str, Any]:
    """Run the GI what-if against the real MC kernel.

    Premium adequacy is judged on the modelled MEAN loss ratio versus the
    caller's target (plus expense/commission load), with VaR99.5/TVaR99
    reported as capital impact. The verdict is a simulation verdict -
    labelled as such everywhere.
    """
    spec.validate()
    line = LineSimSpec(
        line=spec.line,
        freq_dist=spec.freq_dist,
        freq_params=dict(spec.freq_params),
        sev_dist=spec.sev_dist,
        sev_params=dict(spec.sev_params),
    )
    result = simulate_aggregate([line], [[1.0]], spec.n_paths, spec.seed, backend=backend)

    premium_naira = spec.annual_premium_kobo / 100.0
    expected_loss_ratio = result.mean / premium_naira
    combined_ratio = expected_loss_ratio + spec.expense_ratio + spec.commission_ratio
    # Adequacy verdict on the modelled mean (documented; see
    # loss_ratio_percentile for why there is no probabilistic verdict).
    margin = spec.target_loss_ratio - expected_loss_ratio
    if margin >= 0.05:
        verdict = "adequate_on_modelled_mean"
    elif margin >= -0.05:
        verdict = "marginal_on_modelled_mean"
    else:
        verdict = "inadequate_on_modelled_mean"

    reserve_trajectory = None
    if spec.paid_development_pattern is not None:
        # Deterministic runoff of the MODELLED MEAN loss through the
        # caller-supplied cumulative paid pattern (documented assumption).
        prev = 0.0
        trajectory = []
        for t, cum_paid in enumerate(spec.paid_development_pattern, start=1):
            reserve_naira = result.mean * (1.0 - cum_paid)
            trajectory.append(
                {
                    "dev_year": t,
                    "cumulative_paid": round(cum_paid, 10),
                    "paid_in_year_naira": round(result.mean * (cum_paid - prev), 2),
                    "outstanding_reserve_naira": round(reserve_naira, 2),
                }
            )
            prev = cum_paid
        reserve_trajectory = {
            "basis": "modelled mean aggregate loss x caller-supplied paid-development pattern (deterministic)",
            "years": trajectory,
        }

    capital_impact_naira = result.tvar_99 - result.mean  # tail margin over mean
    return {
        "simType": "gi_freqsev_what_if",
        "line": spec.line,
        "labels": _sim_labels(),
        "disclaimer": SIMULATION_DISCLAIMER,
        "kernel": {"backend": result.backend, "n_paths": spec.n_paths, "seed": spec.seed},
        "aggregateLoss": {
            "mean_naira": round(result.mean, 2),
            "var_995_naira": round(result.var_995, 2),
            "tvar_99_naira": round(result.tvar_99, 2),
        },
        "premiumAdequacy": {
            "annual_premium_kobo": spec.annual_premium_kobo,
            "expected_loss_ratio": round(expected_loss_ratio, 6),
            "combined_ratio": round(combined_ratio, 6),
            "target_loss_ratio": spec.target_loss_ratio,
            "verdict": verdict,
            "verdict_basis": (
                "modelled MEAN loss ratio vs target (+-5pt band); the kernel "
                "does not return a loss-ratio distribution - see "
                f"ticket {TICKET_LOSS_DISTRIBUTION}"
            ),
            "expense_kobo": _round_kobo(premium_naira * spec.expense_ratio * 100.0),
            "commission_kobo": _round_kobo(premium_naira * spec.commission_ratio * 100.0),
        },
        "capitalImpact": {
            "tvar_99_minus_mean_naira": round(capital_impact_naira, 2),
            "tvar_99_to_premium": round(result.tvar_99 / premium_naira, 6),
        },
        "reserveTrajectory": reserve_trajectory,
    }


def simulate_life_product(spec: LifeProductSpec) -> dict[str, Any]:
    """Run the term-life what-if through the deterministic profit-test
    engine on the supplied (honestly labelled) mortality basis."""
    spec.validate()
    ages = spec.basis.ages
    idx0 = ages.index(spec.entry_age)
    qx_vec = [spec.basis.qx[idx0 + t] for t in range(spec.term_years)]
    import numpy as np

    surv = list(np.cumprod([1.0 - q for q in qx_vec]))
    premiums = [float(spec.annual_premium_kobo)] * spec.term_years
    expenses = [float(spec.per_policy_expense_kobo)] * spec.term_years
    # Net-premium-style reserve roll-forward is an assumption; v1 uses the
    # honest zero-reserve simplification DISCLOSED here (no reserve strain
    # modelled - the profit signature is pre-reserve). A reserve basis is
    # ticket ACT-SIM-LIFE-RESERVE (2026-11-30).
    reserves = [0.0] * spec.term_years
    pt = profit_test(
        premiums=premiums,
        qx=qx_vec,
        sum_assured=float(spec.sum_assured_kobo),
        per_policy_expenses=expenses,
        premium_expense_rate=spec.premium_expense_rate,
        reserves_end_of_year=reserves,
        survival=surv,
        discount=list(spec.discount_rates),
    )
    return {
        "simType": "term_life_profit_test_what_if",
        "line": spec.line,
        "labels": _sim_labels(),
        "disclaimer": SIMULATION_DISCLAIMER,
        "basis": {
            "code": spec.basis.code,
            "official": spec.basis.official,
            "status": spec.basis.status,
            "source": spec.basis.source,
        },
        "reserveAssumption": (
            "zero end-of-year reserves (pre-reserve profit signature) - "
            "disclosed simplification; reserve-basis roll-forward is ticket "
            "ACT-SIM-LIFE-RESERVE (2026-11-30)"
        ),
        "result": {
            "profit_margin": round(pt.margin, 8),
            "irr": None if pt.irr != pt.irr else round(pt.irr, 8),  # NaN -> null
            "pv_profits_kobo": _round_kobo(pt.pv_profits),
            "pv_premiums_kobo": _round_kobo(pt.pv_premiums),
        },
        "adequacy": {
            "verdict": (
                "profitable_on_modelled_basis" if pt.pv_profits > 0
                else "loss_making_on_modelled_basis"
            ),
            "verdict_basis": "PV of profits sign on the supplied mortality/expense/discount basis",
        },
    }


def run_product_simulation(
    spec: GiProductSpec | LifeProductSpec,
    *,
    backend: Any | None = None,
) -> dict[str, Any]:
    """Dispatch on spec type (the two v1 archetypes)."""
    if isinstance(spec, GiProductSpec):
        return simulate_gi_product(spec, backend=backend)
    if isinstance(spec, LifeProductSpec):
        return simulate_life_product(spec)
    raise SimulationSpecError(f"unknown spec type {type(spec).__name__}")
