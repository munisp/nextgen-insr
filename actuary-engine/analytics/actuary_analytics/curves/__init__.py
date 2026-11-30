"""Discount-curve configs with provenance (W5-D, 2026-11-30).

Currently: the CBN/NGN FGN benchmark curve (config-driven, versioned and
dated, fail-closed on stale/missing data). The parametric/zero-curve
MATHS lives in actuary_analytics.yieldcurve - this package adds the
Nigerian market-data provenance and staleness gate on top.
"""

from .ngn import (
    DATA_DIR,
    METHODS,
    CurveConfigError,
    CurveMissingError,
    CurvePoint,
    NgnCurve,
    StaleCurveError,
    build_ngn_curve,
    load_ngn_curve,
    load_vendored_snapshot,
)
from .persistence import (
    CurveStore,
    InMemoryCurveStore,
    PgCurveStore,
    persist_snapshot,
)

__all__ = [
    "DATA_DIR",
    "METHODS",
    "CurveConfigError",
    "CurveMissingError",
    "CurvePoint",
    "CurveStore",
    "InMemoryCurveStore",
    "NgnCurve",
    "PgCurveStore",
    "StaleCurveError",
    "build_ngn_curve",
    "load_ngn_curve",
    "load_vendored_snapshot",
    "persist_snapshot",
]
