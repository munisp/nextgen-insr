"""Nigeria-specific actuarial bases (W5-D, 2026-11-30).

Published data with provenance where it exists (WHO population life-table
nqx, WHO disease-incidence anchors); loudly-labelled adapted proxies where
publication does not exist (assured lives); typed, ticketed failures where
no honest answer exists (age-graded morbidity, CI incidence). Nothing in
this package is an official Nigerian actuarial table - see the module
docstrings.
"""

from .morbidity import (
    TICKET_AGE_GRADED_MORBIDITY,
    IncidenceAnchor,
    MorbidityBasis,
    MorbidityDataError,
    NoPublishedMorbidityTableError,
    age_graded_morbidity_table,
    anchor_as_basis,
    critical_illness_incidence,
    load_incidence_anchors,
)
from .mortality import (
    AVAILABLE_SEXES,
    AVAILABLE_YEARS,
    GRADUATION_METHOD,
    MAX_AGE,
    BandPoint,
    NigerianMortalityError,
    PublishedBandTable,
    assured_lives_proxy,
    graduated_basis,
    graduate_to_single_ages,
    life_expectancy_at_birth,
    load_who_nqx,
)

__all__ = [
    "AVAILABLE_SEXES",
    "AVAILABLE_YEARS",
    "GRADUATION_METHOD",
    "MAX_AGE",
    "TICKET_AGE_GRADED_MORBIDITY",
    "BandPoint",
    "IncidenceAnchor",
    "MorbidityBasis",
    "MorbidityDataError",
    "NigerianMortalityError",
    "NoPublishedMorbidityTableError",
    "PublishedBandTable",
    "age_graded_morbidity_table",
    "anchor_as_basis",
    "assured_lives_proxy",
    "critical_illness_incidence",
    "graduated_basis",
    "graduate_to_single_ages",
    "life_expectancy_at_birth",
    "load_incidence_anchors",
    "load_who_nqx",
]
