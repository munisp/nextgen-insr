"""
Data Drift Detection Engine

Monitors feature distributions for drift using:
- Population Stability Index (PSI)
- Kolmogorov-Smirnov test
- Jensen-Shannon divergence
- Feature-level and dataset-level drift scores

Triggers retraining when drift exceeds configurable thresholds.

The KS test compares production data against the REAL reference sample
persisted at training time (set_reference). It never reconstructs a
synthetic N(mean, std) reference — if no reference sample was persisted,
the check raises RuntimeError instead of fabricating one.
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from scipy import stats

logger = logging.getLogger(__name__)

# Maximum number of reference samples persisted per feature
MAX_REFERENCE_SAMPLES = 10000


@dataclass
class DriftResult:
    """Result of a drift detection check."""
    feature_name: str
    psi: float
    ks_statistic: float
    ks_pvalue: float
    js_divergence: float
    mean_shift: float
    std_shift: float
    is_drifted: bool
    drift_severity: str  # "none", "minor", "moderate", "severe"

    def to_dict(self) -> dict[str, Any]:
        return {
            "feature_name": self.feature_name,
            "psi": round(self.psi, 6),
            "ks_statistic": round(self.ks_statistic, 6),
            "ks_pvalue": round(self.ks_pvalue, 6),
            "js_divergence": round(self.js_divergence, 6),
            "mean_shift": round(self.mean_shift, 6),
            "std_shift": round(self.std_shift, 6),
            "is_drifted": bool(self.is_drifted),
            "drift_severity": self.drift_severity,
        }


@dataclass
class DatasetDriftReport:
    """Aggregated drift report for a full dataset."""
    model_name: str
    timestamp: float
    n_features: int
    n_drifted: int
    overall_drift_score: float
    should_retrain: bool
    feature_reports: list[DriftResult] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "model_name": self.model_name,
            "timestamp": self.timestamp,
            "n_features": self.n_features,
            "n_drifted": self.n_drifted,
            "overall_drift_score": round(self.overall_drift_score, 6),
            "should_retrain": bool(self.should_retrain),
            "feature_reports": [r.to_dict() for r in self.feature_reports],
        }


@dataclass
class DriftConfig:
    """Configuration for drift detection thresholds."""
    psi_threshold: float = 0.2
    ks_pvalue_threshold: float = 0.01
    js_threshold: float = 0.1
    mean_shift_threshold: float = 0.5
    drift_feature_pct_threshold: float = 0.3
    n_bins: int = 20
    min_samples: int = 100


class DriftDetector:
    """Detects data drift between reference and production distributions."""

    def __init__(self, config: DriftConfig | None = None) -> None:
        self.config = config or DriftConfig()
        self._reference_stats: dict[str, dict[str, Any]] = {}

    def set_reference(self, X_ref: np.ndarray, feature_names: list[str]) -> None:
        """Store reference distribution statistics from training data.

        Persists summary statistics AND a real reference sample per feature
        (deterministically downsampled to MAX_REFERENCE_SAMPLES points) so
        that the KS test compares against actual training data.
        """
        if X_ref.shape[1] != len(feature_names):
            raise ValueError(
                f"Feature count mismatch: {X_ref.shape[1]} vs {len(feature_names)}"
            )

        self._reference_stats = {}
        for i, name in enumerate(feature_names):
            col = X_ref[:, i].astype(np.float64)
            col = col[~np.isnan(col)]
            if len(col) < self.config.min_samples:
                continue

            hist, bin_edges = np.histogram(col, bins=self.config.n_bins, density=True)
            hist = hist / (hist.sum() + 1e-10)

            # Persist a real reference sample (deterministic downsampling of
            # the sorted column — no RNG, fully reproducible).
            if len(col) > MAX_REFERENCE_SAMPLES:
                idx = np.linspace(0, len(col) - 1, MAX_REFERENCE_SAMPLES).astype(int)
                ref_sample = np.sort(col)[idx]
            else:
                ref_sample = col

            self._reference_stats[name] = {
                "mean": float(np.mean(col)),
                "std": float(np.std(col)),
                "min": float(np.min(col)),
                "max": float(np.max(col)),
                "histogram": hist.tolist(),
                "bin_edges": bin_edges.tolist(),
                "n_samples": len(col),
                "reference_sample": ref_sample.astype(float).tolist(),
                "percentiles": {
                    "p5": float(np.percentile(col, 5)),
                    "p25": float(np.percentile(col, 25)),
                    "p50": float(np.percentile(col, 50)),
                    "p75": float(np.percentile(col, 75)),
                    "p95": float(np.percentile(col, 95)),
                },
            }

    def save_reference(self, path: Path) -> None:
        """Save reference statistics to disk."""
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w") as f:
            json.dump(self._reference_stats, f, indent=2)

    def load_reference(self, path: Path) -> None:
        """Load reference statistics from disk."""
        with open(path) as f:
            self._reference_stats = json.load(f)

    def check_drift(
        self,
        X_new: np.ndarray,
        feature_names: list[str],
        model_name: str = "model",
    ) -> DatasetDriftReport:
        """Check for drift between reference and new data."""
        if not self._reference_stats:
            raise RuntimeError("No reference distribution set. Call set_reference() first.")

        feature_reports: list[DriftResult] = []
        drift_scores: list[float] = []

        for i, name in enumerate(feature_names):
            if name not in self._reference_stats:
                continue

            ref = self._reference_stats[name]
            col = X_new[:, i].astype(np.float64)
            col = col[~np.isnan(col)]

            if len(col) < self.config.min_samples:
                continue

            result = self._check_feature_drift(col, ref, name)
            feature_reports.append(result)
            drift_scores.append(result.psi)

        n_drifted = sum(1 for r in feature_reports if r.is_drifted)
        overall_score = float(np.mean(drift_scores)) if drift_scores else 0.0

        drifted_pct = n_drifted / max(len(feature_reports), 1)
        should_retrain = (
            drifted_pct >= self.config.drift_feature_pct_threshold
            or overall_score >= self.config.psi_threshold
        )

        return DatasetDriftReport(
            model_name=model_name,
            timestamp=time.time(),
            n_features=len(feature_reports),
            n_drifted=n_drifted,
            overall_drift_score=overall_score,
            should_retrain=should_retrain,
            feature_reports=feature_reports,
        )

    def _check_feature_drift(
        self,
        new_data: np.ndarray,
        ref_stats: dict[str, Any],
        feature_name: str,
    ) -> DriftResult:
        """Check drift for a single feature."""
        ref_mean = ref_stats["mean"]
        ref_std = max(ref_stats["std"], 1e-8)

        new_mean = float(np.mean(new_data))
        new_std = float(np.std(new_data))

        mean_shift = abs(new_mean - ref_mean) / ref_std
        std_shift = abs(new_std - ref_std) / ref_std

        # PSI
        ref_hist = np.array(ref_stats["histogram"]) + 1e-10
        bin_edges = np.array(ref_stats["bin_edges"])
        new_hist, _ = np.histogram(new_data, bins=bin_edges, density=True)
        # 2026-11-30 (W2-C, ml-audit §11 item 8): when ALL production samples
        # fall outside the reference bin range, density=True divides 0/0 and
        # yields NaN bins — and NaN comparisons read as "no drift", the exact
        # failure live monitoring exists to catch (a total distribution
        # escape). Clamp to epsilon mass instead: PSI then correctly reports
        # near-maximal divergence.
        if not np.isfinite(new_hist).all() or new_hist.sum() <= 0:
            logger.warning(
                "drift check '%s': all %d production samples fall outside the "
                "reference range [%.4g, %.4g] — maximal divergence",
                feature_name, len(new_data), bin_edges[0], bin_edges[-1],
            )
            new_hist = np.full_like(ref_hist, 1e-10)
        else:
            new_hist = new_hist / (new_hist.sum() + 1e-10) + 1e-10
        psi = float(np.sum((new_hist - ref_hist) * np.log(new_hist / ref_hist)))

        # KS test against the persisted real reference sample. A synthetic
        # N(mean, std) reference is never fabricated: if no sample was
        # persisted (e.g. a reference file saved by an older version), the
        # check fails loudly.
        ref_sample = ref_stats.get("reference_sample")
        if not ref_sample:
            logger.error(
                "drift check for feature '%s' cannot run: no persisted "
                "reference sample. Re-run set_reference() with the training "
                "data (or retrain) to persist one — refusing to fabricate a "
                "synthetic N(mean, std) reference distribution.",
                feature_name,
            )
            raise RuntimeError(
                f"No persisted reference sample for feature '{feature_name}'. "
                "Re-run set_reference() with the training data so the KS test "
                "compares against real samples, not a synthetic N(mean, std)."
            )
        ref_samples = np.asarray(ref_sample, dtype=np.float64)
        ks_stat, ks_pval = stats.ks_2samp(ref_samples, new_data)

        # Jensen-Shannon divergence
        ref_norm = ref_hist / ref_hist.sum()
        new_norm = new_hist / new_hist.sum()
        m = 0.5 * (ref_norm + new_norm)
        js_div = float(
            0.5 * np.sum(ref_norm * np.log(ref_norm / m + 1e-10))
            + 0.5 * np.sum(new_norm * np.log(new_norm / m + 1e-10))
        )

        is_drifted = (
            psi > self.config.psi_threshold
            or ks_pval < self.config.ks_pvalue_threshold
            or js_div > self.config.js_threshold
        )

        if psi > 0.5 or js_div > 0.3:
            severity = "severe"
        elif psi > 0.2 or js_div > 0.1:
            severity = "moderate"
        elif psi > 0.1 or js_div > 0.05:
            severity = "minor"
        else:
            severity = "none"

        return DriftResult(
            feature_name=feature_name,
            psi=psi,
            ks_statistic=float(ks_stat),
            ks_pvalue=float(ks_pval),
            js_divergence=js_div,
            mean_shift=mean_shift,
            std_shift=std_shift,
            is_drifted=is_drifted,
            drift_severity=severity,
        )


# ── Live drift monitoring (2026-11-30, W2-C, ml-audit §11 item 8) ────────────
# inference/api_server.py appends every real prediction request's raw feature
# vector to <feature_log_dir>/<model>.jsonl. LiveDriftMonitor consumes those
# logs against the training-time reference distributions persisted by the CT
# pipeline (drift_references/<model>_reference.json) and writes:
#   <status_file>  — JSON per-model drift summary (read by api_server /metrics
#                    and by mlops-governance);
#   <prom_file>    — Prometheus textfile-exposition (.prom) for node_exporter
#                    / prom-file_sd scraping.
# No data → honest "no_data" entries, never fabricated scores.

@dataclass
class LiveDriftConfig:
    """Paths and window for live drift computation."""
    feature_log_dir: Path = Path("continuous_training/inference_logs")
    reference_dir: Path = Path("continuous_training/drift_references")
    status_file: Path = Path("continuous_training/inference_logs/drift_status.json")
    prom_file: Path = Path("continuous_training/inference_logs/ai_ml_drift.prom")
    # Max most-recent requests scored per model per pass (bounds CPU/RAM).
    window_size: int = 5000


class LiveDriftMonitor:
    """Computes drift of live inference traffic vs training references."""

    def __init__(
        self,
        config: LiveDriftConfig | None = None,
        drift_config: DriftConfig | None = None,
    ) -> None:
        self.config = config or LiveDriftConfig()
        self._drift_config = drift_config or DriftConfig()

    @staticmethod
    def read_feature_log(path: Path, window_size: int) -> tuple[list[str], np.ndarray]:
        """Read the most recent `window_size` records from a JSONL feature log.

        Returns (feature_names, X). Raises ValueError when the log has no
        usable rows (handled by the caller as an honest no_data state).
        """
        names: list[str] | None = None
        rows: list[list[float]] = []
        with open(path) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue  # tolerate a torn tail write
                feats = record.get("features")
                if not isinstance(feats, dict) or not feats:
                    continue
                if names is None:
                    names = list(feats.keys())
                rows.append([float(feats.get(n, float("nan"))) for n in names])
        if names is None or not rows:
            raise ValueError(f"no usable feature records in {path}")
        rows = rows[-window_size:]
        return names, np.asarray(rows, dtype=np.float64)

    def compute_live_drift(
        self,
        model_names: list[str] | None = None,
    ) -> dict[str, Any]:
        """Compute drift for every model with both a request log and a
        persisted reference. Writes the status JSON + .prom file and returns
        the status dict."""
        status: dict[str, Any] = {}
        log_dir = Path(self.config.feature_log_dir)

        if model_names is None:
            model_names = sorted(p.stem for p in log_dir.glob("*.jsonl"))

        for model_name in model_names:
            log_path = log_dir / f"{model_name}.jsonl"
            ref_path = Path(self.config.reference_dir) / f"{model_name}_reference.json"

            if not log_path.exists():
                status[model_name] = {"status": "no_data", "reason": "no request log"}
                continue
            if not ref_path.exists():
                status[model_name] = {
                    "status": "no_reference",
                    "reason": "no persisted training reference — run the CT "
                              "pipeline once to persist one",
                }
                continue

            try:
                names, X = self.read_feature_log(log_path, self.config.window_size)
            except ValueError as exc:
                status[model_name] = {"status": "no_data", "reason": str(exc)}
                continue

            detector = DriftDetector(self._drift_config)
            detector.load_reference(ref_path)
            report = detector.check_drift(X, names, model_name)
            status[model_name] = {
                "status": "computed",
                "n_requests": int(X.shape[0]),
                "n_features": report.n_features,
                "n_drifted": report.n_drifted,
                "overall_drift_score": round(report.overall_drift_score, 6),
                "should_retrain": bool(report.should_retrain),
                "computed_at": report.timestamp,
            }

        status_path = Path(self.config.status_file)
        status_path.parent.mkdir(parents=True, exist_ok=True)
        with open(status_path, "w") as f:
            json.dump(status, f, indent=2)

        self._write_prom(status)
        return status

    def _write_prom(self, status: dict[str, Any]) -> None:
        lines = [
            "# HELP ai_ml_drift_overall_score Latest live PSI drift score per model.",
            "# TYPE ai_ml_drift_overall_score gauge",
            "# HELP ai_ml_drift_should_retrain Whether the latest live drift check recommends retraining (1/0).",
            "# TYPE ai_ml_drift_should_retrain gauge",
            "# HELP ai_ml_drift_requests_scored Live requests in the latest drift window.",
            "# TYPE ai_ml_drift_requests_scored gauge",
        ]
        for name, entry in sorted(status.items()):
            if entry.get("status") != "computed":
                continue
            lines.append(
                f'ai_ml_drift_overall_score{{model="{name}"}} {entry["overall_drift_score"]}'
            )
            lines.append(
                f'ai_ml_drift_should_retrain{{model="{name}"}} {1 if entry["should_retrain"] else 0}'
            )
            lines.append(
                f'ai_ml_drift_requests_scored{{model="{name}"}} {entry["n_requests"]}'
            )
        prom_path = Path(self.config.prom_file)
        prom_path.parent.mkdir(parents=True, exist_ok=True)
        with open(prom_path, "w") as f:
            f.write("\n".join(lines) + "\n")


class PerformanceDriftDetector:
    """Monitors model performance degradation over time."""

    def __init__(
        self,
        auc_drop_threshold: float = 0.05,
        f1_drop_threshold: float = 0.10,
        window_size: int = 1000,
    ) -> None:
        self.auc_drop_threshold = auc_drop_threshold
        self.f1_drop_threshold = f1_drop_threshold
        self.window_size = window_size
        self._baseline_metrics: dict[str, float] = {}
        self._predictions: list[float] = []
        self._actuals: list[float] = []

    def set_baseline(self, metrics: dict[str, float]) -> None:
        """Set baseline performance metrics from training evaluation."""
        self._baseline_metrics = metrics.copy()

    def add_prediction(self, predicted: float, actual: float) -> None:
        """Add a prediction-actual pair for monitoring."""
        self._predictions.append(predicted)
        self._actuals.append(actual)

        if len(self._predictions) > self.window_size * 2:
            self._predictions = self._predictions[-self.window_size:]
            self._actuals = self._actuals[-self.window_size:]

    def check_performance(self) -> dict[str, Any]:
        """Check if model performance has degraded."""
        if len(self._predictions) < self.window_size:
            return {
                "status": "insufficient_data",
                "n_samples": len(self._predictions),
                "required": self.window_size,
            }

        preds = np.array(self._predictions[-self.window_size:])
        actuals = np.array(self._actuals[-self.window_size:])

        from sklearn.metrics import roc_auc_score, f1_score
        try:
            current_auc = float(roc_auc_score(actuals, preds))
        except ValueError:
            current_auc = 0.0

        binary_preds = (preds >= 0.5).astype(int)
        current_f1 = float(f1_score(actuals, binary_preds, zero_division=0))

        baseline_auc = self._baseline_metrics.get("auc", 1.0)
        baseline_f1 = self._baseline_metrics.get("f1", 1.0)

        auc_drop = baseline_auc - current_auc
        f1_drop = baseline_f1 - current_f1

        should_retrain = (
            auc_drop > self.auc_drop_threshold
            or f1_drop > self.f1_drop_threshold
        )

        return {
            "status": "degraded" if should_retrain else "healthy",
            "current_auc": round(current_auc, 4),
            "current_f1": round(current_f1, 4),
            "baseline_auc": round(baseline_auc, 4),
            "baseline_f1": round(baseline_f1, 4),
            "auc_drop": round(auc_drop, 4),
            "f1_drop": round(f1_drop, 4),
            "should_retrain": should_retrain,
            "n_samples": len(self._predictions),
        }
