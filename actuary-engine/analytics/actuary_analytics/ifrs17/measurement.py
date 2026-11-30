"""IFRS 17 measurement scaffolding (W5-D, 2026-11-30).

Honest scope. This module implements the General Measurement Model (GMM)
arithmetic that the repo's EXISTING kernels can genuinely support:

* BEL (best-estimate liability): deterministic projection of the group's
  explicit fulfilment cash flows (premiums in; claims + expenses +
  acquisition costs out), discounted with a real curve object
  (``curves.ngn.NgnCurve`` / ``yieldcurve`` kernels - anything exposing
  ``discount(t)``). Replaces the audit-criticised standalone
  ifrs17-engine stub (actuary-audit Q1: "CSM = pv_cash_flows -
  risk_adjustment; RA is a linear scaling heuristic; 7 hardcoded discount
  points").
* RA (risk adjustment): EITHER an explicitly declared margin-on-BEL
  technique (the margin is a labelled assumption, not a heuristic hidden
  in code) OR a kernel-derived percentile margin when the caller supplies
  a ``capital.backend.CapitalResult`` computed from the group's sim spec
  (RA = VaR99.5 - mean of the modelled aggregate loss; confidence level
  is reported truthfully as 99.5% - the only quantile the MC kernel
  contract exposes). Any other confidence level raises (the kernel cannot
  produce it).
* CSM: initial-recognition CSM floors at zero (no day-1 gain: CSM =
  max(0, -(BEL + RA)); a positive fulfilment cash flow makes the group
  ONEROUS and the excess is the loss component). Roll-forward accretes
  interest on the supplied curve and releases by coverage units -
  deterministic, no hidden state.

What this module CANNOT do (explicit raises, dated mapping to the F4/F5
lifelib wave - DO NOT duplicate lifelib when it lands; this scaffolding
is the interim honest measurement path):

* PAA eligibility assessment and PAA measurement            -> ticket ACT-IFRS17-PAA
* VFA (direct participating contracts)                       -> ticket ACT-IFRS17-VFA
* reinsurance held measurement (gross/ceded split)           -> ticket ACT-IFRS17-RI
* OCI disaggregation choice / finance-income split           -> ticket ACT-IFRS17-OCI
* RA confidence levels other than the kernel's 99.5%         -> ticket ACT-IFRS17-RA-CL
* multi-currency groups                                      -> ticket ACT-IFRS17-FX

All tickets dated 2026-11-30; the F4/F5 lifelib wave is the designated
home for the full projection engine.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

TICKETS: dict[str, str] = {
    "paa": "ACT-IFRS17-PAA (2026-11-30) -> F4/F5 lifelib wave",
    "vfa": "ACT-IFRS17-VFA (2026-11-30) -> F4/F5 lifelib wave",
    "reinsurance_held": "ACT-IFRS17-RI (2026-11-30) -> F4/F5 lifelib wave",
    "oci": "ACT-IFRS17-OCI (2026-11-30) -> F4/F5 lifelib wave",
    "ra_confidence": "ACT-IFRS17-RA-CL (2026-11-30) -> F4/F5 lifelib wave",
    "fx": "ACT-IFRS17-FX (2026-11-30) -> F4/F5 lifelib wave",
}

KERNEL_RA_CONFIDENCE = 0.995  # the only quantile ak_montecarlo_aggregate exposes


class Ifrs17CapabilityError(Exception):
    """Requested IFRS 17 capability is out of this module's honest scope -
    ticketed to the F4/F5 lifelib wave; never stub-returned."""


class Ifrs17InputError(Exception):
    """Malformed measurement input (fail-closed validation)."""


@dataclass(frozen=True)
class ContractGroupCashflows:
    """Explicit annual fulfilment cash flows for one group of contracts.

    Amounts in naira (float; kobo rounding is the persistence layer's
    concern). Convention: premiums/outflows as POSITIVE magnitudes; the
    sign is applied by the measurement. coverage_units[t] is the coverage
    provided in year t (e.g. sum insured in force) - the CSM release
    driver. All vectors share one horizon (years 1..n).
    """

    group_code: str
    as_of: str
    premiums_in: tuple[float, ...]
    claims_out: tuple[float, ...]
    expenses_out: tuple[float, ...]
    coverage_units: tuple[float, ...]
    acquisition_costs: float = 0.0  # incurred at inception (t=0)

    def validate(self) -> int:
        n = len(self.claims_out)
        for name, v in (("premiums_in", self.premiums_in),
                        ("expenses_out", self.expenses_out),
                        ("coverage_units", self.coverage_units)):
            if len(v) != n:
                raise Ifrs17InputError(
                    f"{name} length {len(v)} != claims_out length {n}"
                )
        if n < 1:
            raise Ifrs17InputError("at least one projection year is required")
        for name, v in (("premiums_in", self.premiums_in),
                        ("claims_out", self.claims_out),
                        ("expenses_out", self.expenses_out)):
            if any(x < 0 for x in v):
                raise Ifrs17InputError(f"{name} must be non-negative magnitudes")
        if any(cu <= 0 for cu in self.coverage_units):
            raise Ifrs17InputError("coverage_units must be positive in every year")
        if self.acquisition_costs < 0:
            raise Ifrs17InputError("acquisition_costs must be non-negative")
        return n


@dataclass(frozen=True)
class RaConfig:
    """Risk-adjustment technique.

    method "margin_on_bel": RA = margin_pct x BEL_outflows (BEL before
    premium inflows) - an explicitly declared entity technique; the
    margin is an assumption and is recorded.
    method "kernel_percentile": RA = (VaR99.5 - mean) of the modelled
    aggregate loss, from a caller-supplied capital.backend.CapitalResult.
    confidence must equal KERNEL_RA_CONFIDENCE (0.995) - anything else
    raises Ifrs17CapabilityError (the kernel cannot produce it).
    """

    method: str
    margin_pct: float | None = None
    confidence: float | None = None


@dataclass(frozen=True)
class GmmMeasurement:
    group_code: str
    as_of: str
    bel: float  # PV(outflows) - PV(inflows), discounted at the curve
    bel_outflows: float
    bel_inflows: float
    ra: float
    ra_technique: str
    ra_confidence_disclosed: float | None
    csm_initial: float
    loss_component: float
    onerous: bool
    horizon_years: int


def _pv(amounts: Sequence[float], curve: Any) -> float:
    return float(sum(a * float(curve.discount(float(t))) for t, a in enumerate(amounts, start=1)))


def measure_gmm(
    group: ContractGroupCashflows,
    curve: Any,
    ra: RaConfig,
    *,
    kernel_result: Any | None = None,
) -> GmmMeasurement:
    """Initial-recognition GMM measurement on a real discount curve."""
    n = group.validate()
    if not hasattr(curve, "discount"):
        raise Ifrs17InputError("curve must expose discount(t) - a hardcoded rate is not a curve")

    bel_out = _pv(group.claims_out, curve) + _pv(group.expenses_out, curve) + float(
        group.acquisition_costs
    )
    bel_in = _pv(group.premiums_in, curve)
    bel = bel_out - bel_in

    if ra.method == "margin_on_bel":
        if ra.margin_pct is None or not (0.0 <= ra.margin_pct < 1.0):
            raise Ifrs17InputError("margin_on_bel requires margin_pct in [0, 1)")
        ra_value = ra.margin_pct * bel_out
        technique = (
            f"explicit margin-on-BEL technique: RA = {ra.margin_pct:.4f} x "
            "PV(claims+expenses+acquisition) - declared assumption, not a "
            "confidence-level derivation"
        )
        disclosed = None
    elif ra.method == "kernel_percentile":
        if ra.confidence != KERNEL_RA_CONFIDENCE:
            raise Ifrs17CapabilityError(
                f"RA at confidence {ra.confidence} is not available: the MC "
                "kernel contract exposes VaR99.5 only - ticket "
                f"{TICKETS['ra_confidence']}"
            )
        if kernel_result is None:
            raise Ifrs17InputError(
                "kernel_percentile RA requires a capital.backend.CapitalResult "
                "computed from this group's sim spec - none supplied"
            )
        ra_value = float(kernel_result.var_995) - float(kernel_result.mean)
        technique = (
            "kernel-derived percentile margin: VaR99.5 - mean of the modelled "
            "aggregate loss (capital.backend, seeded); disclosed confidence 99.5%"
        )
        disclosed = KERNEL_RA_CONFIDENCE
    else:
        raise Ifrs17InputError(f"unknown RA method {ra.method!r}")

    fulfilment = bel + ra_value
    if fulfilment < 0.0:
        csm_initial, loss_component, onerous = -fulfilment, 0.0, False
    else:
        csm_initial, loss_component, onerous = 0.0, fulfilment, True

    return GmmMeasurement(
        group_code=group.group_code,
        as_of=group.as_of,
        bel=bel,
        bel_outflows=bel_out,
        bel_inflows=bel_in,
        ra=ra_value,
        ra_technique=technique,
        ra_confidence_disclosed=disclosed,
        csm_initial=csm_initial,
        loss_component=loss_component,
        onerous=onerous,
        horizon_years=n,
    )


def csm_rollforward(
    csm_initial: float,
    coverage_units: Sequence[float],
    curve: Any,
) -> list[dict[str, float]]:
    """Deterministic CSM roll-forward: per year, accrete interest at the
    curve's zero rate then release in proportion to the year's coverage
    units over the remaining coverage units.

    Documented v1 simplification: interest accretion uses the supplied
    (current) curve rather than a locked-in initial-recognition curve;
    when the supplied curve IS the initial-recognition curve the two
    coincide. Locked-in curve separation is part of ticket
    ACT-IFRS17-OCI's F4/F5 scope.
    """
    if csm_initial < 0:
        raise Ifrs17InputError("csm_initial cannot be negative")
    cu = [float(c) for c in coverage_units]
    if not cu or any(c <= 0 for c in cu):
        raise Ifrs17InputError("coverage_units must be positive in every year")
    import math

    schedule: list[dict[str, float]] = []
    balance = float(csm_initial)
    for t, cu_t in enumerate(cu, start=1):
        rate = float(curve.zero(float(t)))  # continuous zero rate at year t
        balance_after_interest = balance * math.exp(rate)
        accreted = balance_after_interest - balance
        remaining = sum(cu[t - 1 :])
        release = balance_after_interest * (cu_t / remaining)
        closing = balance_after_interest - release
        schedule.append(
            {
                "year": float(t),
                "opening": round(balance, 6),
                "interest_accreted": round(accreted, 6),
                "release": round(release, 6),
                "closing": round(closing, 6),
                "coverage_unit_share": round(cu_t / remaining, 10),
            }
        )
        balance = closing
    return schedule


# ── Out-of-scope capabilities: loud, ticketed, never stubbed ─────────────────

def paa_measurement(*_args: Any, **_kwargs: Any) -> None:
    raise Ifrs17CapabilityError(
        "PAA eligibility/measurement is out of scope for this scaffolding - "
        f"ticket {TICKETS['paa']}"
    )


def vfa_measurement(*_args: Any, **_kwargs: Any) -> None:
    raise Ifrs17CapabilityError(
        "VFA (direct participating contracts) is out of scope - ticket "
        f"{TICKETS['vfa']}"
    )


def reinsurance_held_measurement(*_args: Any, **_kwargs: Any) -> None:
    raise Ifrs17CapabilityError(
        "reinsurance HELD measurement (gross/ceded split) is out of scope - "
        f"ticket {TICKETS['reinsurance_held']}"
    )


def oci_disaggregation(*_args: Any, **_kwargs: Any) -> None:
    raise Ifrs17CapabilityError(
        "OCI disaggregation / insurance finance income-expense split is out "
        f"of scope - ticket {TICKETS['oci']}"
    )
