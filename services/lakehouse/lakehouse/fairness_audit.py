"""fairness_audit.py — 2026-12-03 (W32 P2 #17)

NDPR-aligned fairness audit for candidate models. Computes, per protected
group (where the attribute is lawfully available and NDPR-permitted):

  - demographic parity difference  |P(ŷ=1|g=a) − P(ŷ=1|g=b)|
  - equalized odds difference      max over outcome y of |TPR_a − TPR_b| (and FPR)
  - calibration by group           mean predicted vs observed rate per group

A candidate FAILS the audit when any metric exceeds the configured
threshold — the J-workflow records the report URI on act_model_registry and
the candidate can never reach `validated` (design §3.3 gate).

Inputs are REAL scored rows (DataFrame of {group, score, label, decision})
produced from the Gold datasets — never synthetic fixtures on the audit path.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd

logger = logging.getLogger("lakehouse.fairness_audit")

# Regulatory posture defaults (documented in the W32 design §4.2.4).
DEFAULT_PARITY_THRESHOLD = 0.10
DEFAULT_EQUALIZED_ODDS_THRESHOLD = 0.10
DEFAULT_CALIBRATION_THRESHOLD = 0.05
MIN_GROUP_SIZE = 30  # a metric on fewer rows is noise, not evidence


@dataclass
class GroupMetrics:
    group: str
    size: int
    selection_rate: float
    tpr: float | None
    fpr: float | None
    calibration_gap: float | None


@dataclass
class FairnessReport:
    attribute: str
    groups: list[GroupMetrics] = field(default_factory=list)
    demographic_parity_diff: float | None = None
    equalized_odds_diff: float | None = None
    max_calibration_gap: float | None = None
    passed: bool = False
    failures: list[str] = field(default_factory=list)
    skipped_reason: str | None = None


def _safe_rate(num: float, den: float) -> float | None:
    return num / den if den > 0 else None


def audit_fairness(
    df: pd.DataFrame,
    *,
    attribute: str,
    decision_col: str = "decision",
    label_col: str = "label",
    score_col: str = "score",
    parity_threshold: float = DEFAULT_PARITY_THRESHOLD,
    eo_threshold: float = DEFAULT_EQUALIZED_ODDS_THRESHOLD,
    calibration_threshold: float = DEFAULT_CALIBRATION_THRESHOLD,
    min_group_size: int = MIN_GROUP_SIZE,
) -> FairnessReport:
    """Run the fairness audit. `decision` truthy = positive (favourable) outcome."""
    report = FairnessReport(attribute=attribute)

    required = {attribute, decision_col}
    missing = required - set(df.columns)
    if missing:
        report.skipped_reason = f"missing columns: {sorted(missing)}"
        return report
    if df.empty:
        report.skipped_reason = "no rows"
        return report

    work = df.copy()
    work["_pos"] = work[decision_col].astype(bool)
    has_labels = label_col in work.columns

    rates: dict[str, float] = {}
    tprs: dict[str, float] = {}
    fprs: dict[str, float] = {}
    cal_gaps: dict[str, float] = {}

    for group, gdf in work.groupby(attribute):
        if len(gdf) < min_group_size:
            logger.info("fairness: group %r skipped (n=%d < %d)", group, len(gdf), min_group_size)
            continue
        g = str(group)
        sel = float(gdf["_pos"].mean())
        rates[g] = sel

        tpr = fpr = cal = None
        if has_labels:
            labels = gdf[label_col].astype(bool)
            positives = labels.sum()
            negatives = len(labels) - positives
            tpr = _safe_rate(float((gdf["_pos"] & labels).sum()), float(positives))
            fpr = _safe_rate(float((gdf["_pos"] & ~labels).sum()), float(negatives))
            if score_col in gdf.columns:
                cal = abs(float(gdf[score_col].mean()) - float(labels.mean()))
        report.groups.append(GroupMetrics(
            group=g, size=len(gdf), selection_rate=sel,
            tpr=tpr, fpr=fpr, calibration_gap=cal,
        ))
        if tpr is not None:
            tprs[g] = tpr
        if fpr is not None:
            fprs[g] = fpr
        if cal is not None:
            cal_gaps[g] = cal

    if len(rates) < 2:
        report.skipped_reason = "fewer than two groups with sufficient size"
        return report

    report.demographic_parity_diff = max(rates.values()) - min(rates.values())
    eo_components = []
    if len(tprs) >= 2:
        eo_components.append(max(tprs.values()) - min(tprs.values()))
    if len(fprs) >= 2:
        eo_components.append(max(fprs.values()) - min(fprs.values()))
    report.equalized_odds_diff = max(eo_components) if eo_components else None
    report.max_calibration_gap = max(cal_gaps.values()) if cal_gaps else None

    failures: list[str] = []
    if report.demographic_parity_diff > parity_threshold:
        failures.append(
            f"demographic_parity {report.demographic_parity_diff:.4f} > {parity_threshold}")
    if report.equalized_odds_diff is not None and report.equalized_odds_diff > eo_threshold:
        failures.append(
            f"equalized_odds {report.equalized_odds_diff:.4f} > {eo_threshold}")
    if report.max_calibration_gap is not None and report.max_calibration_gap > calibration_threshold:
        failures.append(
            f"calibration {report.max_calibration_gap:.4f} > {calibration_threshold}")

    report.failures = failures
    report.passed = not failures
    return report


def report_to_dict(report: FairnessReport) -> dict[str, Any]:
    return {
        "attribute": report.attribute,
        "passed": report.passed,
        "failures": report.failures,
        "skippedReason": report.skipped_reason,
        "demographicParityDiff": report.demographic_parity_diff,
        "equalizedOddsDiff": report.equalized_odds_diff,
        "maxCalibrationGap": report.max_calibration_gap,
        "groups": [
            {
                "group": g.group,
                "size": g.size,
                "selectionRate": g.selection_rate,
                "tpr": g.tpr,
                "fpr": g.fpr,
                "calibrationGap": g.calibration_gap,
            }
            for g in report.groups
        ],
    }
