"""CBN/NGN discount curve (W5-D, 2026-11-30).

Config-driven FGN (Federal Government of Nigeria) benchmark yield curve
for reserving / IFRS 17 discounting, replacing the audit-criticised
hardcoded discount points in the standalone ifrs17-engine (actuary-audit
Q8: "ifrs17-engine hardcodes 7 discount points; no CBN/FGN-bond data
connector").

Honest scope (v1):
* The curve is loaded from a VERSIONED, DATED config (JSON) whose every
  point carries its own source + observation date - see
  ``data/fgn_snapshot_2026-11-30.json`` for the provenance-stamped example
  (CBN primary-auction marginal rates at the short end, secondary
  benchmark quotes beyond; the 2Y point is flagged as derived and the
  missing long end is an openly documented coverage gap, not silently
  extrapolated).
* Quoted FGN benchmark yields are PAR/bond yields. v1 treats them as
  annually-compounded yields and converts to continuous zero rates via
  r = ln(1+y) - a documented approximation. Full par-bond bootstrapping
  with coupon schedules is ticket ACT-NGN-CURVE-BOOTSTRAP (2026-11-30).
* Construction: "loglinear" uses the yieldcurve module's ZeroBootstrap
  (log-linear interpolation between nodes - deterministic, no solver);
  "nss" fits the existing Nelson-Siegel-Svensson kernel when >= 6 quotes
  exist. Both are the repo's real kernels; nothing numeric is re-implemented
  here.

FAIL-CLOSED POSTURE (hard requirement): a missing config file, an
unknown/malformed config, a currency other than NGN, a non-positive
tenor, or ANY point older than ``maxAgeDays`` relative to the requested
as-of date raises - reserving/IFRS17 discounting must never silently run
on a stale or invented curve.
"""

from __future__ import annotations

import datetime as _dt
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from ..yieldcurve.curve import (
    NelsonSiegelSvensson,
    ZeroBootstrap,
    fit_nelson_siegel_svensson,
)

DATA_DIR = Path(__file__).resolve().parent / "data"

METHODS = ("loglinear", "nss")


class CurveMissingError(Exception):
    """Config file (or a required key) is absent - fail closed."""


class CurveConfigError(Exception):
    """Config present but malformed (fail closed)."""


class StaleCurveError(Exception):
    """Curve or point older than maxAgeDays at the requested as-of -
    reserving/IFRS17 must stop, not discount on stale rates."""


@dataclass(frozen=True)
class CurvePoint:
    tenor_years: float
    yield_pct: float
    observed_at: str
    source: str
    derived: bool = False


@dataclass(frozen=True)
class NgnCurve:
    """A validated NGN discount curve built from a provenance-stamped
    config. ``curve`` is a yieldcurve.kernel object (ZeroBootstrap or
    NelsonSiegelSvensson)."""

    curve_code: str
    version: str
    as_of: str
    method: str
    points: tuple[CurvePoint, ...]
    provenance: dict[str, Any]
    curve: ZeroBootstrap | NelsonSiegelSvensson

    def discount(self, t: float) -> float:
        return float(self.curve.discount(t))

    def zero(self, t: float) -> float:
        return float(self.curve.zero(t))

    def discount_vector(self, n_years: int) -> list[float]:
        """Annual discount factors [d(1)..d(n)] - the shape the annuity /
        IFRS17 BEL consumers use."""
        if n_years < 1:
            raise ValueError("n_years must be >= 1")
        return [self.discount(float(t)) for t in range(1, n_years + 1)]


def _parse_date(value: str, what: str) -> _dt.date:
    try:
        return _dt.date.fromisoformat(value)
    except (TypeError, ValueError) as exc:
        raise CurveConfigError(f"{what} is not an ISO date: {value!r}") from exc


def _require(doc: dict, key: str) -> Any:
    if key not in doc or doc[key] in (None, ""):
        raise CurveMissingError(f"curve config missing required key {key!r}")
    return doc[key]


def build_ngn_curve(
    doc: dict[str, Any],
    *,
    as_of: _dt.date | None = None,
) -> NgnCurve:
    """Validate a curve config dict and build the curve. Fail-closed on
    every malformed or stale input."""
    if not isinstance(doc, dict):
        raise CurveConfigError("curve config must be a JSON object")
    as_of = as_of or _dt.date.today()

    currency = str(_require(doc, "currency"))
    if currency != "NGN":
        raise CurveConfigError(
            f"curve currency must be NGN, got {currency!r} - refusing to "
            "discount NGN liabilities on a foreign curve"
        )
    curve_code = str(_require(doc, "curveCode"))
    version = str(_require(doc, "version"))
    config_as_of = _parse_date(str(_require(doc, "asOf")), "asOf")
    max_age_days = int(_require(doc, "maxAgeDays"))
    if max_age_days < 1:
        raise CurveConfigError("maxAgeDays must be >= 1")
    method = str(doc.get("method", "loglinear"))
    if method not in METHODS:
        raise CurveConfigError(f"method must be one of {METHODS}, got {method!r}")

    if (as_of - config_as_of).days > max_age_days:
        raise StaleCurveError(
            f"curve {curve_code} v{version} is dated {config_as_of} which is "
            f"{(as_of - config_as_of).days}d before as-of {as_of} "
            f"(maxAgeDays={max_age_days}) - refresh the FGN snapshot before "
            "discounting"
        )

    raw_points = _require(doc, "points")
    if not isinstance(raw_points, list) or len(raw_points) < 2:
        raise CurveConfigError("curve needs at least 2 points")
    points: list[CurvePoint] = []
    for i, p in enumerate(raw_points):
        try:
            tenor = float(p["tenorYears"])
            yld = float(p["yieldPct"])
            observed = str(p["observedAt"])
            source = str(p["source"])
        except (KeyError, TypeError, ValueError) as exc:
            raise CurveConfigError(f"point {i} malformed: {exc}") from exc
        if tenor <= 0.0:
            raise CurveConfigError(f"point {i}: tenorYears must be > 0, got {tenor}")
        if not (0.0 < yld < 100.0):
            raise CurveConfigError(
                f"point {i}: yieldPct {yld} outside (0, 100) - sanity bound"
            )
        obs = _parse_date(observed, f"point {i} observedAt")
        if (as_of - obs).days > max_age_days:
            raise StaleCurveError(
                f"curve point {i} (tenor {tenor}y) observed {obs} is "
                f"{(as_of - obs).days}d before as-of {as_of} "
                f"(maxAgeDays={max_age_days}) - a partial refresh is not "
                "acceptable; refresh the whole snapshot"
            )
        points.append(
            CurvePoint(tenor, yld, observed, source, bool(p.get("derived", False)))
        )
    tenors = [p.tenor_years for p in points]
    if any(b <= a for a, b in zip(tenors, tenors[1:])):
        raise CurveConfigError("tenors must be strictly increasing")

    # v1 documented approximation: quoted FGN benchmark yields are treated
    # as annually-compounded yields; continuous zero r = ln(1 + y).
    m = np.asarray(tenors, dtype=float)
    z = np.log1p(np.asarray([p.yield_pct for p in points]) / 100.0)

    if method == "nss":
        if len(points) < 6:
            raise CurveConfigError(
                f"NSS fit requires >= 6 quotes, got {len(points)} - use "
                "method 'loglinear' for sparse snapshots"
            )
        curve: ZeroBootstrap | NelsonSiegelSvensson = fit_nelson_siegel_svensson(m, z)
    else:
        curve = ZeroBootstrap(
            tuple(float(v) for v in m), tuple(float(v) for v in z)
        )

    return NgnCurve(
        curve_code=curve_code,
        version=version,
        as_of=str(_require(doc, "asOf")),
        method=method,
        points=tuple(points),
        provenance=dict(doc.get("provenance") or {}),
        curve=curve,
    )


def load_ngn_curve(
    path: str | Path,
    *,
    as_of: _dt.date | None = None,
) -> NgnCurve:
    """Load and validate a curve config from disk (fail-closed)."""
    p = Path(path)
    if not p.exists():
        raise CurveMissingError(
            f"NGN curve config not found: {p} - discounting cannot proceed "
            "without a versioned, dated FGN curve"
        )
    try:
        with open(p, encoding="utf-8") as fh:
            doc = json.load(fh)
    except json.JSONDecodeError as exc:
        raise CurveConfigError(f"curve config {p} is not valid JSON: {exc}") from exc
    return build_ngn_curve(doc, as_of=as_of)


def load_vendored_snapshot(*, as_of: _dt.date | None = None) -> NgnCurve:
    """Load the provenance-stamped FGN snapshot vendored with the repo."""
    return load_ngn_curve(DATA_DIR / "fgn_snapshot_2026-11-30.json", as_of=as_of)
