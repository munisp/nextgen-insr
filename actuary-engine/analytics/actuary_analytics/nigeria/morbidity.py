"""Nigerian morbidity module (W5-D, 2026-11-30).

Honest state of the world (actuary-audit Q8: "Morbidity/health tables
MISSING - none found"): there is NO published Nigerian morbidity table -
neither an official insured-lives morbidity basis (NAICOM/NHIA publish
none) nor an age-graded population sickness table. This module therefore
ships two things and nothing more:

1. PUBLISHED population disease-incidence anchors for Nigeria from the WHO
   Global Health Observatory (tuberculosis and malaria incidence, vendored
   verbatim with indicator codes + retrieval date under ``data/``). These
   are whole-population, all-ages estimates - calibration CONTEXT for
   health-portfolio what-ifs, never a pricing table.
2. A ``MorbidityBasis`` structure + loader with the same provenance
   enforcement as the mortality side (``official`` is schema-enforced
   False), so that when NHIA/NAICOM or an industry experience study
   produces a real table it has a typed, gated home.

Anything beyond that - an age-graded Nigerian morbidity table, critical-
illness incidence rates, hospital-utilization frequencies by age band -
raises ``NoPublishedMorbidityTableError`` with a dated ticket reference
rather than returning fabricated numbers.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

DATA_DIR = Path(__file__).resolve().parent / "data"

# Dated ticket: age-graded Nigerian morbidity basis requires an NHIA
# utilization extract or an industry experience study; until one is
# sourced and provenance-stamped, requests fail closed here.
TICKET_AGE_GRADED_MORBIDITY = "ACT-NG-MORBIDITY-001 (2026-11-30)"


class NoPublishedMorbidityTableError(Exception):
    """Requested morbidity basis does not exist as a published table and
    this module refuses to fabricate one."""


class MorbidityDataError(Exception):
    """Vendored anchor data missing or malformed (fail-closed)."""


@dataclass(frozen=True)
class IncidenceAnchor:
    """One WHO-published population incidence indicator for Nigeria."""

    indicator_code: str
    name: str
    unit: str
    values_by_year: dict[int, float]
    api: str

    def latest(self) -> tuple[int, float]:
        year = max(self.values_by_year)
        return year, self.values_by_year[year]


@dataclass(frozen=True)
class MorbidityBasis:
    """A versioned morbidity basis. ``official`` is False by construction
    here; only a compliance-loaded NHIA/NAICOM-approved basis may flip it
    (mirrors the mortality/assumptions posture - illustrative bases can
    never be marked filing-ready)."""

    code: str
    name: str
    kind: str  # population_incidence_anchor | insured_experience
    source: str
    retrieved_on: str
    payload: dict[str, Any] = field(default_factory=dict)
    official: bool = False
    disclaimer: str = (
        "Population disease-incidence context only - NOT an insured "
        "morbidity table and not usable for health pricing or statutory "
        "valuation."
    )


def load_incidence_anchors() -> list[IncidenceAnchor]:
    """Load the vendored WHO incidence anchors (fail-closed if absent)."""
    path = DATA_DIR / "who_nga_morbidity_anchors.json"
    if not path.exists():
        raise MorbidityDataError(
            f"vendored WHO morbidity anchors missing: {path} - refusing to "
            "fabricate morbidity data"
        )
    with open(path, encoding="utf-8") as fh:
        doc = json.load(fh)
    anchors = []
    for a in doc["anchors"]:
        anchors.append(
            IncidenceAnchor(
                indicator_code=str(a["indicatorCode"]),
                name=str(a["name"]),
                unit=str(a["unit"]),
                values_by_year={int(k): float(v) for k, v in a["valuesByYear"].items()},
                api=str(a["api"]),
            )
        )
    if not anchors:
        raise MorbidityDataError("vendored morbidity anchors file is empty")
    return anchors


def anchor_as_basis(indicator_code: str) -> MorbidityBasis:
    """Wrap one published anchor as a labelled MorbidityBasis."""
    for a in load_incidence_anchors():
        if a.indicator_code == indicator_code:
            year, value = a.latest()
            return MorbidityBasis(
                code=f"WHO-NGA-{indicator_code}",
                name=(
                    f"WHO Nigeria population anchor: {a.name} "
                    f"(latest published year {year}: {value} {a.unit})"
                ),
                kind="population_incidence_anchor",
                source=f"WHO GHO indicator {indicator_code}, retrieved 2026-11-30 ({a.api})",
                retrieved_on="2026-11-30",
                payload={"unit": a.unit, "valuesByYear": a.values_by_year},
                official=False,
            )
    raise MorbidityDataError(
        f"indicator {indicator_code!r} not in the vendored anchors - "
        "nothing is loaded that was not fetched and provenance-stamped"
    )


def age_graded_morbidity_table(*_args: Any, **_kwargs: Any) -> MorbidityBasis:
    """There is no published age-graded Nigerian morbidity table.

    This function exists so callers hit a loud, typed, ticketed failure
    instead of a stub or a fabricated table. See ticket
    ACT-NG-MORBIDITY-001 (2026-11-30): source an NHIA utilization extract
    or industry experience study, graduate it, and load it through this
    module's provenance gate.
    """
    raise NoPublishedMorbidityTableError(
        "no published age-graded Nigerian morbidity table exists "
        f"(ticket {TICKET_AGE_GRADED_MORBIDITY}); vendored WHO population "
        "incidence anchors are available via load_incidence_anchors() as "
        "calibration context only"
    )


def critical_illness_incidence(*_args: Any, **_kwargs: Any) -> MorbidityBasis:
    """No published Nigerian CI incidence series exists - fail closed with
    the ticket (never a scaled UK/CMI or invented grid)."""
    raise NoPublishedMorbidityTableError(
        "no published Nigerian critical-illness incidence series exists "
        f"(ticket {TICKET_AGE_GRADED_MORBIDITY}); refusing to rescale a "
        "foreign table and label it Nigerian"
    )
