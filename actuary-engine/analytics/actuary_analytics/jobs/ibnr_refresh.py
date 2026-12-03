"""ibnr_refresh.py — 2026-12-03 (W32 P2 #13, J22)

Semi-annual IBNR development-factor refresh. Builds the cumulative paid
triangle from the platform's REAL claims rows (via the existing
reserving.data_source loader — DATABASE_URL / file fallback) and computes
volume-weighted age-to-age link ratios with the reserving library.

Output is a candidate assumption set (LDF vector + selected tail) returned
to the caller — NOTHING writes act_assumption_sets here. Promotion flows
through the governance lifecycle like every other W32 candidate.

Fail-closed: no claims source or a degenerate triangle →
DataSourceUnavailableError / ValueError.
"""

from __future__ import annotations

import logging
from typing import Any

import numpy as np

from actuary_analytics.reserving.data_source import DataSourceUnavailableError, load_claims
from actuary_analytics.reserving.triangles import cumulative_triangle_from_claims

logger = logging.getLogger(__name__)

MIN_ORIGIN_PERIODS = 3  # a triangle with fewer origins cannot support an honest LDF vector


def _volume_weighted_ldfs(cum: np.ndarray) -> list[float]:
    """Volume-weighted age-to-age factors on a cumulative origin×dev matrix
    (NaN = unobserved cell). Textbook chain-ladder link ratios:
    ldf_j = Σ_i cum[i, j+1] / Σ_i cum[i, j] over origins with both cells."""
    n_dev = cum.shape[1]
    ldfs: list[float] = []
    for j in range(n_dev - 1):
        base = cum[:, j]
        nxt = cum[:, j + 1]
        mask = (~np.isnan(base)) & (~np.isnan(nxt)) & (base > 0)
        if not mask.any():
            break
        ldfs.append(float(nxt[mask].sum() / base[mask].sum()))
    return ldfs


def run_ibnr_refresh(*, what: str = "IBNR factor refresh") -> dict[str, Any]:
    """Compute fresh volume-weighted development factors from real claims."""
    rows, source = load_claims(what=what)
    if not rows:
        raise DataSourceUnavailableError(what)

    tri = cumulative_triangle_from_claims(rows, what=what)
    origins = [str(o) for o in tri.origin]
    if len(origins) < MIN_ORIGIN_PERIODS:
        raise ValueError(
            f"ibnr_refresh_degenerate_triangle: {len(origins)} origin periods < "
            f"{MIN_ORIGIN_PERIODS} — link ratios would be noise, refresh refused"
        )

    # chainladder Triangle.values is (1, 1, n_origins, n_devs)
    cum = np.asarray(tri.values, dtype=float)[0, 0]
    cum = np.where(cum == 0, np.nan, cum)
    if np.isnan(cum[:, :2]).any():
        raise ValueError(
            "ibnr_refresh_ragged_base: some origin periods lack the first two "
            "development cells — cannot form age-to-age ratios honestly"
        )

    ldfs = _volume_weighted_ldfs(cum)
    if not ldfs:
        raise ValueError("ibnr_refresh_no_factors: no valid development column pair")
    cdf = float(np.prod(ldfs))

    return {
        "source": source,
        "originPeriods": origins,
        "ldfs": [round(x, 6) for x in ldfs],
        "cdfToUltimate": round(cdf, 6),
        "triangle": {
          origins[i]: [None if np.isnan(v) else round(float(v), 2) for v in cum[i]]
          for i in range(len(origins))
        },
        "claimRows": len(rows),
    }
