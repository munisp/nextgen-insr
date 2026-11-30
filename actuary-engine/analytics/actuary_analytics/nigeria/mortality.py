"""Nigerian mortality module (W5-D, 2026-11-30).

PROVENANCE HONESTY IS THE GATE for this module. Read this before using
anything here:

* There is NO official published Nigerian assured-lives mortality table
  known to this project, and NAICOM has not published/approved one. This
  module therefore does NOT and CANNOT ship an "official Nigerian mortality
  table" - any artefact claiming that would be fabricated.
* What IS shipped, with full provenance (publisher + indicator + year +
  retrieval date in every artefact):
    - ``WHO-NGA-NQX-2019`` / ``WHO-NGA-NQX-2023``: the WHO Global Health
      Observatory published abridged life-table nqx for Nigeria (indicator
      LIFE_0000000030), vendored verbatim under ``data/``. These are
      WHO-published POPULATION mortality estimates (all causes), NOT
      insured/assured-lives mortality.
* Everything downstream of those bands is DERIVED and labelled as such:
    - ``graduate_to_single_ages`` converts the abridged bands to a
      single-age qx grid using the documented constant-force-within-band
      assumption plus a Gompertz extrapolation for the open 85+ band
      (the published 85+ nqx = 1.0 by construction and is unusable as a
      1-year rate). DERIVED, not published.
    - ``assured_lives_proxy`` applies a caller-supplied selection factor to
      the population grid. This is an ADAPTED PROXY and is labelled
      ``ADAPTED PROXY`` in code, in the basis name, and in its source
      string. The selection factor is an ASSUMPTION the caller must supply
      with a rationale - it is never defaulted, because no published
      Nigerian insured-lives experience exists to calibrate one.
* ``official`` stays False on every basis produced here; the assumptions
  module (assumptions/sets.py) already schema-enforces that
  official=False bases can never be marked NAICOM filing-ready. That
  posture is unchanged.

The graduated grid replaces the audit-criticised ``ILLUSTRATIVE-NGA-2020``
zero-padded sample (actuary-audit Q8: "6 hand-picked sample points
zero-padded to 101 ages - zeros between sampled ages") with a grid that is
real at the band anchors (WHO-published) and honestly graduated between
them.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from ..life.mortality import MortalityBasis

DATA_DIR = Path(__file__).resolve().parent / "data"

#: WHO nqx vintages vendored under data/ (loader fails closed on anything else).
AVAILABLE_YEARS = (2019, 2023)
#: Sex keys present in the vendored extracts.
AVAILABLE_SEXES = ("both", "male", "female")

GRADUATION_METHOD = (
    "constant force of mortality within each published band "
    "(q_1yr = 1 - (1 - nqx)**(1/n)); open 85+ band extrapolated by an "
    "ordinary-least-squares Gompertz fit on log(-log(1-q)) over ages "
    "55-84, single-year q capped at 1.0 and the grid terminated at age "
    "100 with q=1. DERIVED from WHO-published band anchors - not itself "
    "a published table."
)

MAX_AGE = 100  # terminal age of the graduated grid (q=1 enforced)
_GOMPERTZ_FIT_LO = 55  # fit window for the 85+ extrapolation
_GOMPERTZ_FIT_HI = 85


class NigerianMortalityError(Exception):
    """Unknown vintage/sex, malformed vendored data, or a request this
    module honestly cannot serve (fail-closed)."""


@dataclass(frozen=True)
class BandPoint:
    """One published abridged band anchor."""

    age_start: int
    age_end_exclusive: int | None  # None for the open terminal band (85+)
    nqx: float


@dataclass(frozen=True)
class PublishedBandTable:
    """A vendored WHO abridged nqx table with provenance."""

    table_code: str
    year: int
    sex: str
    bands: tuple[BandPoint, ...]
    provenance: dict

    @property
    def is_population_mortality(self) -> bool:
        """Always True for this module: WHO life tables are population
        mortality, never assured lives. Exposed so callers cannot mistake
        the basis."""
        return True


def _load_extract(year: int) -> dict:
    path = DATA_DIR / f"who_nga_nqx_{year}.json"
    if not path.exists():
        raise NigerianMortalityError(
            f"vendored WHO extract missing: {path} - refusing to fabricate "
            "mortality data"
        )
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def load_who_nqx(year: int = 2023, sex: str = "both") -> PublishedBandTable:
    """Load a vendored WHO-published Nigeria abridged nqx table.

    Fails closed on unknown year/sex (only the vendored, provenance-stamped
    extracts are loadable; nothing is ever interpolated between vintages).
    """
    if year not in AVAILABLE_YEARS:
        raise NigerianMortalityError(
            f"WHO Nigeria nqx vintage {year} not vendored "
            f"(available: {AVAILABLE_YEARS})"
        )
    if sex not in AVAILABLE_SEXES:
        raise NigerianMortalityError(
            f"sex must be one of {AVAILABLE_SEXES}, got {sex!r}"
        )
    doc = _load_extract(year)
    bands = tuple(
        BandPoint(
            age_start=int(b["ageStart"]),
            age_end_exclusive=(
                None if b["ageEndExclusive"] is None else int(b["ageEndExclusive"])
            ),
            nqx=float(b["nqx"][sex]),
        )
        for b in doc["bands"]
    )
    for b in bands:
        if not (0.0 <= b.nqx <= 1.0):
            raise NigerianMortalityError(
                f"malformed vendored extract {doc['tableCode']}: nqx out of "
                f"range at age {b.age_start}"
            )
    return PublishedBandTable(
        table_code=str(doc["tableCode"]),
        year=int(doc["year"]),
        sex=sex,
        bands=bands,
        provenance=dict(doc["provenance"]),
    )


def _band_one_year_q(nqx: float, n: int) -> float:
    """Constant-force-of-mortality within a band: q_1yr = 1-(1-nqx)**(1/n)."""
    if n <= 0:
        raise ValueError("band width must be positive")
    return float(1.0 - (1.0 - nqx) ** (1.0 / n))


def graduate_to_single_ages(table: PublishedBandTable) -> tuple[list[int], list[float]]:
    """Graduate published abridged bands to a single-age qx grid 0..100.

    Method = GRADUATION_METHOD (module constant, pinned in tests). The
    published open-band value (85+, nqx == 1.0 by construction) is never
    used as a rate; ages 85..100 come from the documented Gompertz
    extrapolation of the 55-84 graduated values.
    """
    qx: dict[int, float] = {}
    for band in table.bands:
        if band.age_end_exclusive is None:
            continue  # open band - handled by the Gompertz tail below
        n = band.age_end_exclusive - band.age_start
        q1 = _band_one_year_q(band.nqx, n)
        for age in range(band.age_start, band.age_end_exclusive):
            qx[age] = q1

    fit_ages = np.array([a for a in sorted(qx) if _GOMPERTZ_FIT_LO <= a < _GOMPERTZ_FIT_HI])
    if fit_ages.size < 6:
        raise NigerianMortalityError(
            "vendored bands too sparse for the documented Gompertz tail - "
            "refusing to extrapolate"
        )
    mu = -np.log1p(-np.array([qx[int(a)] for a in fit_ages]))  # -log(1-q)
    if np.any(mu <= 0.0):
        raise NigerianMortalityError("non-positive band force - cannot fit Gompertz tail")
    # Gompertz: log(mu) linear in age (OLS, deterministic).
    slope, intercept = np.polyfit(fit_ages.astype(float), np.log(mu), 1)
    for age in range(_GOMPERTZ_FIT_HI, MAX_AGE + 1):
        mu_a = float(np.exp(intercept + slope * age))
        qx[age] = min(1.0, 1.0 - float(np.exp(-mu_a)))
    qx[MAX_AGE] = 1.0  # terminal age enforced

    ages = list(range(0, MAX_AGE + 1))
    return ages, [qx[a] for a in ages]


def graduated_basis(year: int = 2023, sex: str = "both") -> MortalityBasis:
    """The graduated single-age POPULATION mortality grid as a
    MortalityBasis. official=False, status labels it DERIVED-population;
    it must not be used as an assured-lives pricing basis - use
    assured_lives_proxy (with an explicit, documented selection
    assumption) for what-if work."""
    table = load_who_nqx(year, sex)
    ages, qx = graduate_to_single_ages(table)
    return MortalityBasis(
        code=f"WHO-NGA-POP-{year}-{sex.upper()}",
        name=(
            f"WHO Nigeria population mortality {year} ({sex}), graduated to "
            "single ages - DERIVED from WHO-published abridged bands; "
            "population mortality, NOT an assured-lives table"
        ),
        basis="WHO_POPULATION_DERIVED",
        gender={"both": "unisex", "male": "male", "female": "female"}[sex],
        ages=ages,
        qx=[round(v, 10) for v in qx],
        source=(
            f"WHO GHO indicator LIFE_0000000030 (Nigeria, {year}), retrieved "
            "2026-11-30; graduated per nigeria.mortality.GRADUATION_METHOD"
        ),
        status="derived_population_reference",
        official=False,
    )


def assured_lives_proxy(
    year: int,
    sex: str,
    selection: float,
    rationale: str,
) -> MortalityBasis:
    """ADAPTED PROXY: WHO population grid x a caller-supplied selection
    factor.

    THIS IS NOT A PUBLISHED NIGERIAN MORTALITY TABLE. It is the WHO
    population grid scaled by ``selection`` - an explicit ASSUMPTION the
    caller supplies together with ``rationale`` (both are recorded in the
    basis provenance). The module deliberately has NO default factor: no
    published Nigerian insured-lives experience exists to calibrate one,
    so inventing a default would be fabrication. Use for simulation /
    sensitivity work only; never for filings (official=False and the
    assumptions module blocks filing-readiness on that).
    """
    if not (0.0 < selection <= 1.5):
        raise NigerianMortalityError(
            f"selection factor {selection} outside the sane (0, 1.5] bound - "
            "a proxy outside this range needs a documented experience study, "
            "not a silent multiplier"
        )
    if not rationale or len(rationale.strip()) < 20:
        raise NigerianMortalityError(
            "assured_lives_proxy requires a rationale (>= 20 chars) recorded "
            "with the basis - an undocumented selection factor is a "
            "fabricated one"
        )
    base = graduated_basis(year, sex)
    qx = [min(1.0, q * selection) for q in base.qx]
    return MortalityBasis(
        code=f"ADAPTED-PROXY-NGA-{year}-{sex.upper()}",
        name=(
            f"ADAPTED PROXY assured-lives mortality (WHO NGA {year} {sex} "
            f"population x selection {selection:.3f}) - NOT a published "
            "Nigerian mortality table; selection factor is a documented "
            "assumption, not calibrated to Nigerian insured experience"
        ),
        basis="ADAPTED_PROXY_WHO_POPULATION",
        gender=base.gender,
        ages=base.ages,
        qx=[round(v, 10) for v in qx],
        source=(
            f"ADAPTED PROXY - {base.source}; selection factor {selection:.4f} "
            f"supplied by caller, rationale: {rationale.strip()}"
        ),
        status="adapted_proxy_not_official",
        official=False,
    )


def life_expectancy_at_birth(ages: list[int], qx: list[float]) -> float:
    """Discrete curtate e0 from a single-age grid (documented approximation:
    deaths on the birthday within each year; terminal age = end of grid).
    Cross-checked in tests against the WHO-published e0 with a documented
    tolerance - the abridged graduation cannot reproduce WHO's own
    continuous life-table methods exactly."""
    surv = 1.0
    e0 = 0.0
    for q in qx:
        e0 += surv * (1.0 - 0.5 * q)  # half-year exposure for deaths in-year
        surv *= 1.0 - q
        if surv <= 0.0:
            break
    return float(e0)
