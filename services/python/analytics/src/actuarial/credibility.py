"""Bühlmann-Straub credibility — pure, deterministic, no I/O.

2026-12-06 W27: actuarial methods core, part 1 of 2.
Method: Bühlmann-Straub model for blending segment-specific GLM relativity
with the portfolio mean. The key parameters are:
  - m_i  = exposure (earned premium or policy count) in segment i
  - x_ij = observed pure premium in segment i, year j
  - n_i  = number of observations in segment i

The credibility factor Z_i for segment i is:
  Z_i = m_i / (m_i + K)
where K = expected process variance / variance of hypothetical means.

Reference: Klugman, Panjer & Willmot, "Loss Models", 5th ed., Ch. 20.
"""

import math
from typing import List, Dict, Any
import numpy as np


class InsufficientDataError(Exception):
    """Raised when data is too sparse for credible estimation."""
    pass


def buhlmann_straub_k(
    segment_data: List[Dict[str, Any]],
    min_segments: int = 2,
    min_total_exposure: float = 100.0,
) -> float:
    """Estimate Bühlmann-Straub K = EPV / VHM.

    segment_data: list of dicts with keys:
      - 'segment_id': str
      - 'exposures': list of exposure weights (one per year/period)
      - 'observations': list of observed values (pure premium, loss ratio, etc.)

    Returns K > 0. Raises InsufficientDataError if too sparse.
    """
    if len(segment_data) < min_segments:
        raise InsufficientDataError(
            f"Need >= {min_segments} segments for Bühlmann-Straub, got {len(segment_data)}"
        )

    total_exposure = sum(
        sum(seg.get("exposures", [])) for seg in segment_data
    )
    if total_exposure < min_total_exposure:
        raise InsufficientDataError(
            f"Total exposure {total_exposure} < {min_total_exposure}"
        )

    # Overall weighted mean
    weighted_sum = 0.0
    total_m = 0.0
    for seg in segment_data:
        exposures = np.array(seg["exposures"], dtype=float)
        observations = np.array(seg["observations"], dtype=float)
        if len(exposures) == 0 or len(observations) == 0:
            continue
        weighted_sum += np.sum(exposures * observations)
        total_m += np.sum(exposures)

    if total_m <= 0:
        raise InsufficientDataError("Total exposure weight is zero")

    mu = weighted_sum / total_m

    # Expected Process Variance (EPV): weighted average of within-segment variances
    epv_num = 0.0
    epv_den = 0.0
    for seg in segment_data:
        exposures = np.array(seg["exposures"], dtype=float)
        observations = np.array(seg["observations"], dtype=float)
        if len(exposures) == 0:
            continue
        m_i = np.sum(exposures)
        n_i = len(exposures)
        if n_i < 2:
            continue
        seg_mean = np.sum(exposures * observations) / m_i
        # Within-segment variance, weighted by exposure
        var_i = np.sum(exposures * (observations - seg_mean) ** 2) / m_i
        epv_num += (n_i - 1) * var_i
        epv_den += (n_i - 1)

    if epv_den <= 0:
        raise InsufficientDataError("Cannot estimate process variance (need >= 2 obs per segment)")

    epv = epv_num / epv_den

    # Variance of Hypothetical Means (VHM)
    vhm_num = 0.0
    vhm_den = 0.0
    for seg in segment_data:
        exposures = np.array(seg["exposures"], dtype=float)
        observations = np.array(seg["observations"], dtype=float)
        if len(exposures) == 0:
            continue
        m_i = np.sum(exposures)
        seg_mean = np.sum(exposures * observations) / m_i
        vhm_num += m_i * (seg_mean - mu) ** 2
        vhm_den += m_i

    # Bias correction for VHM
    vhm = (vhm_num / vhm_den) - (epv / vhm_den) if vhm_den > 0 else 0.0
    vhm = max(vhm, 1e-12)  # prevent negative or zero VHM

    k = epv / vhm
    return max(k, 1e-6)


def buhlmann_straub_blend(
    segment_data: List[Dict[str, Any]],
    portfolio_mean: float,
    k: float,
) -> Dict[str, Dict[str, float]]:
    """Blend segment-specific means with portfolio mean using Bühlmann-Straub.

    Returns dict: segment_id -> {'z': Z, 'segment_mean': x_bar, 'blended': blend}
    """
    results = {}
    for seg in segment_data:
        seg_id = seg["segment_id"]
        exposures = np.array(seg["exposures"], dtype=float)
        observations = np.array(seg["observations"], dtype=float)
        m_i = np.sum(exposures)
        if m_i <= 0:
            results[seg_id] = {
                "z": 0.0,
                "segment_mean": None,
                "blended": portfolio_mean,
            }
            continue
        x_bar = np.sum(exposures * observations) / m_i
        z = m_i / (m_i + k)
        z = min(z, 1.0)
        blended = z * x_bar + (1 - z) * portfolio_mean
        results[seg_id] = {
            "z": round(float(z), 6),
            "segment_mean": round(float(x_bar), 6),
            "blended": round(float(blended), 6),
        }
    return results
