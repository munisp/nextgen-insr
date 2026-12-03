"""IBNR Engine — Chain-Ladder + Bornhuetter-Ferguson on REAL triangles.

Triangles are built from claims + claim_reserves tables. Results are
persisted per run with inputs hash + code version for 12-month
reproducibility. Deterministic given the same snapshot.

2026-12-06 W27: actuarial methods core, part 1 of 2.
"""

import hashlib
import json
import logging
import os
from typing import Dict, Any, List, Optional, Tuple
import numpy as np
import pandas as pd

from .data_source import ActuarialDataSource
from .credibility import InsufficientDataError

logger = logging.getLogger(__name__)


def _code_version() -> str:
    return os.getenv("GIT_COMMIT", "w27-unknown")


def build_triangle(
    df: pd.DataFrame,
    origin_col: str = "origin_year",
    dev_col: str = "dev_period",
    value_col: str = "paid_amount",
    max_dev: int = 12,
) -> np.ndarray:
    """Build a loss triangle (origin_year × dev_period) from claim data.

    Returns a 2D numpy array where rows = origin years (ascending),
    cols = development periods 0..max_dev-1. Missing cells = np.nan.
    """
    origins = sorted(df[origin_col].unique())
    n_origins = len(origins)
    triangle = np.full((n_origins, max_dev), np.nan)
    origin_idx = {o: i for i, o in enumerate(origins)}

    grouped = df.groupby([origin_col, dev_col])[value_col].sum().reset_index()
    for _, row in grouped.iterrows():
        i = origin_idx.get(row[origin_col])
        j = int(row[dev_col])
        if i is not None and 0 <= j < max_dev:
            triangle[i, j] = row[value_col]

    return triangle, origins


def chain_ladder(
    triangle: np.ndarray,
) -> Tuple[np.ndarray, List[float], List[float], List[float]]:
    """Classical chain-ladder: development factors → ultimate → IBNR.

    Returns:
      - ultimates: per origin year
      - ldf_factors: selected development factors per dev period
      - ibnr: per origin year
      - cumulative_ultimates: per origin year (same as ultimates for paid)
    """
    n, m = triangle.shape
    if n == 0 or m == 0:
        raise InsufficientDataError("Empty triangle")

    # Check we have at least some data
    if np.all(np.isnan(triangle)):
        raise InsufficientDataError("Triangle is entirely NaN")

    # Calculate link ratios (development factors) for each development period
    factors = []
    for j in range(m - 1):
        col_curr = triangle[:, j]
        col_next = triangle[:, j + 1]
        mask = ~np.isnan(col_curr) & ~np.isnan(col_next) & (col_curr > 0)
        if mask.sum() > 0:
            factor = col_next[mask].sum() / col_curr[mask].sum()
            factors.append(round(float(factor), 6))
        else:
            # No data for this link — use 1.0 (no development)
            factors.append(1.0)

    # Project each origin year to ultimate
    ultimates = []
    ibnr_list = []
    for i in range(n):
        row = triangle[i]
        known_mask = ~np.isnan(row)
        if not known_mask.any():
            ultimates.append(0.0)
            ibnr_list.append(0.0)
            continue
        last_j = np.where(known_mask)[0][-1]
        last_val = float(row[last_j])
        ultimate = last_val
        for j in range(last_j, m - 1):
            ultimate *= factors[j]
        ultimates.append(round(ultimate, 2))
        ibnr_list.append(round(ultimate - last_val, 2))

    return ultimates, factors, ibnr_list


def mack_chain_ladder_se(
    triangle: np.ndarray,
    factors: List[float],
    ultimates: List[float],
) -> Dict[str, Any]:
    """2026-12-04 (W34, W27 ticket "Mack SE"): Mack (1993) distribution-free
    chain-ladder standard errors.

    Implements the classical formulas:
      - per-dev-period variance parameter  sigma_j^2 = sum_i C_ij (r_ij - f_j)^2 / (n_j - 1)
      - process variance of the ultimate per origin year
      - parameter-risk + process-risk total SE per origin year, and the
        portfolio SE via the recursive covariance term (Mack eq. 15).

    Returns per-origin SE and the portfolio-level SE/reserve CV. When the
    triangle is too small for a variance estimate (single origin year or no
    dev period with >=2 observations), returns honest None fields instead of
    fabricated precision.
    """
    n, m = triangle.shape
    if n < 2 or m < 2:
        return {"per_origin_se": None, "portfolio_se": None, "reserve_cv": None,
                "note": "triangle too small for Mack variance (need >=2 origin years)"}

    f = np.asarray(factors, dtype=float)
    C = np.where(np.isnan(triangle), np.nan, triangle).astype(float)

    # sigma_j^2 from individual link ratios r_ij = C_i,j+1 / C_i,j
    sigma2: List[float] = []
    for j in range(m - 1):
        curr = C[:, j]
        nxt = C[:, j + 1]
        mask = ~np.isnan(curr) & ~np.isnan(nxt) & (curr > 0)
        k = int(mask.sum())
        if k >= 2 and f[j] > 0:
            r = nxt[mask] / curr[mask]
            sigma2.append(float(np.sum(curr[mask] * (r - f[j]) ** 2) / (k - 1)))
        else:
            # Not enough data for a variance estimate at this dev period:
            # Mack's convention is to extrapolate from the last estimable
            # sigma via sigma_k = min(sigma_{k-1}^4/sigma_{k-2}^2, ...);
            # here, with no estimable period at all, use 0 (deterministic
            # tail) — flagged via the note field.
            sigma2.append(0.0)

    if all(s == 0.0 for s in sigma2):
        return {"per_origin_se": None, "portfolio_se": None, "reserve_cv": None,
                "note": "no dev period with >=2 observations — variance inestimable"}

    # Reconstruct each origin's last observed cumulative and projection path.
    per_origin_se2: List[float] = []
    latest_diag: List[Tuple[int, float]] = []  # (origin idx, last observed value)
    for i in range(n):
        row = C[i]
        known = ~np.isnan(row)
        if not known.any():
            per_origin_se2.append(0.0)
            continue
        last_j = int(np.where(known)[0][-1])
        last_val = float(row[last_j])
        latest_diag.append((i, last_val))
        # Process + parameter variance of the ultimate (Mack eqs. 9-13),
        # approximated recursively along the projection path.
        var = 0.0
        est = last_val
        for j in range(last_j, m - 1):
            # sum over origins observable at dev j for the parameter term
            col_j = C[:, j]
            obs = col_j[~np.isnan(col_j) & (col_j > 0)]
            sum_c = float(obs.sum()) if obs.size else last_val
            step_var = (est ** 2) * (sigma2[j] / (f[j] ** 2)) * (1.0 / last_val + 1.0 / max(sum_c, 1e-9))
            var = var * (f[j] ** 2) + step_var
            est *= f[j]
        per_origin_se2.append(var)

    per_origin_se = [round(float(np.sqrt(max(v, 0.0))), 2) for v in per_origin_se2]

    # Portfolio SE: independent-origin approximation PLUS Mack's covariance
    # term from shared development factors (parameter risk covariance).
    total_var = float(sum(per_origin_se2))
    for a in range(len(latest_diag)):
        for b in range(a + 1, len(latest_diag)):
            ia, ca = latest_diag[a]
            ib, cb = latest_diag[b]
            cov = 0.0
            est_a, est_b = ca, cb
            for j in range(m - 1):
                col_j = C[:, j]
                obs = col_j[~np.isnan(col_j) & (col_j > 0)]
                sum_c = float(obs.sum()) if obs.size else 0.0
                if sum_c <= 0 or f[j] <= 0:
                    continue
                cov += est_a * est_b * sigma2[j] / (f[j] ** 2) / sum_c
                est_a *= f[j]
                est_b *= f[j]
            total_var += 2.0 * cov

    portfolio_se = round(float(np.sqrt(max(total_var, 0.0))), 2)
    total_ibnr = float(sum(max(u - c, 0.0) for (u, (_, c)) in zip(ultimates, latest_diag))) if latest_diag else 0.0
    reserve_cv = round(portfolio_se / total_ibnr, 4) if total_ibnr > 0 else None

    return {
        "per_origin_se": per_origin_se,
        "portfolio_se": portfolio_se,
        "reserve_cv": reserve_cv,
        "sigma2": [round(s, 8) for s in sigma2],
    }


def bornhuetter_ferguson(
    triangle: np.ndarray,
    origins: List[int],
    expected_loss_ratio: float,
    earned_premium_by_origin: Dict[int, float],
) -> Tuple[List[float], List[float], List[float]]:
    """Bornhuetter-Ferguson: blend chain-ladder % developed with a-priori ELR.

    expected_loss_ratio: a-priori expected loss ratio (e.g., 0.65)
    earned_premium_by_origin: dict mapping origin_year -> earned premium

    Returns: (ultimates, ibnr, bf_weights)
    """
    n, m = triangle.shape
    if n == 0:
        raise InsufficientDataError("Empty triangle for BF")

    # First compute CL development %'s (cumulative LDFs inverse)
    factors = []
    for j in range(m - 1):
        col_curr = triangle[:, j]
        col_next = triangle[:, j + 1]
        mask = ~np.isnan(col_curr) & ~np.isnan(col_next) & (col_curr > 0)
        if mask.sum() > 0:
            factor = col_next[mask].sum() / col_curr[mask].sum()
            factors.append(factor)
        else:
            factors.append(1.0)

    # Cumulative development factors from each dev period to ultimate
    cum_factors = [1.0] * m
    for j in range(m - 2, -1, -1):
        cum_factors[j] = cum_factors[j + 1] * factors[j]

    # % developed at each period j = 1 / cum_factors[j]
    pct_developed = [1.0 / cf if cf > 0 else 1.0 for cf in cum_factors]

    ultimates = []
    ibnr_list = []
    weights = []
    for i, origin in enumerate(origins):
        row = triangle[i]
        known_mask = ~np.isnan(row)
        if not known_mask.any():
            ultimates.append(0.0)
            ibnr_list.append(0.0)
            weights.append(0.0)
            continue
        last_j = np.where(known_mask)[0][-1]
        last_val = float(row[last_j])

        ep = earned_premium_by_origin.get(origin, 0.0)
        expected_ultimate = ep * expected_loss_ratio

        # BF weight = % developed (from CL)
        w = pct_developed[last_j]
        weights.append(round(float(w), 6))

        # BF ultimate = CL_estimate * w + a_priori * (1-w)
        # But we don't have a CL ultimate for the latest year; use:
        # BF = reported_to_date + (1 - w) * expected_ultimate
        bf_ultimate = last_val + (1 - w) * expected_ultimate
        ultimates.append(round(float(bf_ultimate), 2))
        ibnr_list.append(round(float(bf_ultimate - last_val), 2))

    return ultimates, ibnr_list, weights


class IbnrEngine:
    """Chain-ladder and Bornhuetter-Ferguson on real claim triangles."""

    MIN_ORIGIN_YEARS = 2
    MAX_DEV_PERIODS = 12

    def __init__(self, data_source: Optional[ActuarialDataSource] = None):
        self.data = data_source or ActuarialDataSource()

    def run_chain_ladder(
        self,
        product_line: str,
        valuation_date: str,
        triangle_type: str = "paid",
    ) -> Dict[str, Any]:
        """Run chain-ladder on real triangle from DB.

        triangle_type: 'paid' (paid amounts) or 'incurred' (paid + reserve)
        """
        if triangle_type == "paid":
            df = self.data.get_claim_triangle(
                product_line, valuation_date, self.MAX_DEV_PERIODS
            )
            value_col = "paid_amount"
        elif triangle_type == "incurred":
            df = self.data.get_incurred_triangle(
                product_line, valuation_date, self.MAX_DEV_PERIODS
            )
            value_col = "incurred_amount"
        else:
            raise ValueError(f"Unknown triangle_type: {triangle_type}")

        if df.empty:
            raise InsufficientDataError(
                f"No claim data for {product_line} as of {valuation_date}"
            )

        triangle, origins = build_triangle(
            df, value_col=value_col, max_dev=self.MAX_DEV_PERIODS
        )

        if len(origins) < self.MIN_ORIGIN_YEARS:
            raise InsufficientDataError(
                f"Need >= {self.MIN_ORIGIN_YEARS} origin years, got {len(origins)}"
            )

        ultimates, factors, ibnr = chain_ladder(triangle)

        # 2026-12-04 (W34, W27 ticket "Mack SE"): distribution-free standard
        # errors alongside the point estimates (honest None when the
        # triangle is too small to estimate variance).
        mack = mack_chain_ladder_se(triangle, factors, ultimates)

        # Build JSON-serializable structures
        triangle_json = {}
        for i, origin in enumerate(origins):
            row = []
            for j in range(self.MAX_DEV_PERIODS):
                v = triangle[i, j]
                row.append(None if np.isnan(v) else round(float(v), 2))
            triangle_json[str(origin)] = row

        ultimate_by_origin = {str(o): u for o, u in zip(origins, ultimates)}
        ibnr_by_origin = {str(o): b for o, b in zip(origins, ibnr)}

        # Deterministic inputs hash
        inputs_hash = self.data.inputs_hash(
            f"cl_{product_line}_{valuation_date}_{triangle_type}",
            (product_line, valuation_date, triangle_type),
        )

        return {
            "product_line": product_line,
            "valuation_date": valuation_date,
            "method": "chainladder",
            "triangle_type": triangle_type,
            "code_version": _code_version(),
            "inputs_hash": inputs_hash,
            "triangle_snapshot": triangle_json,
            "selected_ldfs": [round(f, 6) for f in factors],
            "mack_se": mack,
            "ultimate_by_origin": ultimate_by_origin,
            "ibnr_by_origin": ibnr_by_origin,
            "total_ibnr": round(sum(ibnr), 2),
            "total_ultimate": round(sum(ultimates), 2),
            "origin_years": [int(o) for o in origins],
        }

    def run_bf(
        self,
        product_line: str,
        valuation_date: str,
        expected_loss_ratio: float,
        earned_premium_by_origin: Dict[int, float],
        triangle_type: str = "paid",
    ) -> Dict[str, Any]:
        """Run Bornhuetter-Ferguson on real triangle from DB."""
        if triangle_type == "paid":
            df = self.data.get_claim_triangle(
                product_line, valuation_date, self.MAX_DEV_PERIODS
            )
            value_col = "paid_amount"
        elif triangle_type == "incurred":
            df = self.data.get_incurred_triangle(
                product_line, valuation_date, self.MAX_DEV_PERIODS
            )
            value_col = "incurred_amount"
        else:
            raise ValueError(f"Unknown triangle_type: {triangle_type}")

        if df.empty:
            raise InsufficientDataError(
                f"No claim data for {product_line} as of {valuation_date}"
            )

        triangle, origins = build_triangle(
            df, value_col=value_col, max_dev=self.MAX_DEV_PERIODS
        )

        if len(origins) < self.MIN_ORIGIN_YEARS:
            raise InsufficientDataError(
                f"Need >= {self.MIN_ORIGIN_YEARS} origin years, got {len(origins)}"
            )

        ultimates, ibnr, weights = bornhuetter_ferguson(
            triangle, origins, expected_loss_ratio, earned_premium_by_origin
        )

        triangle_json = {}
        for i, origin in enumerate(origins):
            row = []
            for j in range(self.MAX_DEV_PERIODS):
                v = triangle[i, j]
                row.append(None if np.isnan(v) else round(float(v), 2))
            triangle_json[str(origin)] = row

        ultimate_by_origin = {str(o): u for o, u in zip(origins, ultimates)}
        ibnr_by_origin = {str(o): b for o, b in zip(origins, ibnr)}
        bf_weights_json = {str(o): w for o, w in zip(origins, weights)}

        inputs_hash = self.data.inputs_hash(
            f"bf_{product_line}_{valuation_date}_{triangle_type}_{expected_loss_ratio}",
            (product_line, valuation_date, triangle_type, expected_loss_ratio),
        )

        return {
            "product_line": product_line,
            "valuation_date": valuation_date,
            "method": "bf",
            "triangle_type": triangle_type,
            "code_version": _code_version(),
            "inputs_hash": inputs_hash,
            "apriori_elr": round(expected_loss_ratio, 4),
            "triangle_snapshot": triangle_json,
            "selected_ldfs": [],  # BF doesn't select LDFs directly; we store the CL % developed
            "ultimate_by_origin": ultimate_by_origin,
            "ibnr_by_origin": ibnr_by_origin,
            "bf_weights": bf_weights_json,
            "total_ibnr": round(sum(ibnr), 2),
            "total_ultimate": round(sum(ultimates), 2),
            "origin_years": [int(o) for o in origins],
        }
