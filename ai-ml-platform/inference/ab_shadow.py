"""A/B champion/challenger SHADOW serving (2026-11-30, W2-E, ml-audit §11).

Shadow mode ONLY (this module's honest scope boundary):
  - the CHAMPION answers every request exactly as before — latency contract
    and response schema are untouched;
  - the CHALLENGER scores the SAME feature vector in a FastAPI background
    task (after the response is sent) and both results + model versions are
    appended to `<model>_ab_shadow.jsonl` in the existing W2-C feature-log
    directory (AI_ML_FEATURE_LOG_DIR). A sibling file, NOT the feature log
    itself — the drift consumer's row contract is preserved.

Env:
  AI_ML_AB_SHADOW_ENABLED   "true" to enable (default off)
  AI_ML_AB_MODELS           comma allowlist (default: the five feed-forward
                            models; gnn_fraud excluded — different input
                            signature, honestly out of scope)
  AI_ML_AB_CHALLENGER_DIR   weights dir for challengers
                            (default: <weights>/challenger)
  AI_ML_AB_DISAGREE_THRESHOLD  |Δscore| above this = disagreement (0.1)

Challenger weights are `<name>.pt` (+ optional `<name>_metadata.json` with
a "version" field) in the challenger dir. A challenger FAILURE never
affects the champion response: it is logged loudly and the shadow row
records the error honestly (no fabricated challenger score).
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch

# Model classes/kwargs mirror inference/api_server.py's registry specs for
# the feed-forward models (gnn_fraud excluded — see module docstring).
from models.fraud_detection.model import FraudDetectionNet
from models.churn_prediction.model import ChurnPredictionNet
from models.claims_adjudication.model import ClaimsAdjudicationNet
from models.credit_scoring.model import CreditScoringNet
from models.anomaly_detection.model import TransactionAutoencoder

# Honest scope: only the three single-score models. claims_adjudication and
# credit_scoring are MULTI-HEAD (their endpoints return structured
# outcome/score objects via model.predict(), not one comparable scalar) —
# shadow comparison for them needs per-head agreement metrics and is a
# future ticket, NOT silently approximated here.
SHADOWABLE_MODELS: dict[str, tuple[type, dict[str, Any]]] = {
    "fraud_detection": (FraudDetectionNet, {"n_numeric": 15, "n_binary": 3, "n_categorical_embed": 4}),
    "churn_prediction": (ChurnPredictionNet, {"n_features": 20}),
    "anomaly_detection": (TransactionAutoencoder, {"n_features": 8}),
}

# Anomaly autoencoder: the champion endpoint maps reconstruction error →
# score via min(1, error / (threshold * 2)) with threshold 0.5; the
# challenger score uses the IDENTICAL transform (same threshold) so deltas
# are apples-to-apples. fraud/churn: sigmoid, matching the endpoints.
_PROB_MODELS = {"fraud_detection", "churn_prediction"}
_ANOMALY_THRESHOLD = 0.5  # api_server.py's tuned threshold — kept in sync


class ABShadowConfig:
    def __init__(self, weights_dir: Path | str = "weights") -> None:
        self.enabled = os.environ.get("AI_ML_AB_SHADOW_ENABLED", "").lower() == "true"
        raw = os.environ.get("AI_ML_AB_MODELS", "")
        self.models: set[str] = (
            {m.strip() for m in raw.split(",") if m.strip()}
            if raw else set(SHADOWABLE_MODELS)
        )
        self.challenger_dir = Path(os.environ.get(
            "AI_ML_AB_CHALLENGER_DIR", str(Path(weights_dir) / "challenger")))
        self.log_dir = Path(os.environ.get(
            "AI_ML_FEATURE_LOG_DIR", "continuous_training/inference_logs"))
        self.disagree_threshold = float(os.environ.get(
            "AI_ML_AB_DISAGREE_THRESHOLD", "0.1"))


class ChallengerRegistry:
    """Loads challenger weights from the challenger dir (champion registry
    is untouched). Missing/failed challengers are reported honestly."""

    def __init__(self, config: ABShadowConfig) -> None:
        self.config = config
        self.models: dict[str, torch.nn.Module] = {}
        self.versions: dict[str, str] = {}
        self.load_errors: dict[str, str] = {}

    def load_all(self) -> None:
        if not self.config.enabled:
            return
        for name in self.config.models:
            spec = SHADOWABLE_MODELS.get(name)
            if spec is None:
                self.load_errors[name] = "not shadowable (see SHADOWABLE_MODELS)"
                continue
            cls, kwargs = spec
            weights = self.config.challenger_dir / f"{name}.pt"
            if not weights.exists():
                self.load_errors[name] = f"no challenger weights at {weights}"
                continue
            try:
                model = cls(**kwargs)
                model.load_state_dict(torch.load(weights, weights_only=True))
                model.eval()
                self.models[name] = model
                meta_path = self.config.challenger_dir / f"{name}_metadata.json"
                if meta_path.exists():
                    meta = json.loads(meta_path.read_text())
                    self.versions[name] = str(meta.get("version") or meta.get("model_version") or "unknown")
                else:
                    self.versions[name] = f"mtime-{int(weights.stat().st_mtime)}"
                print(f"  [ABShadow] challenger {name}: loaded ({self.versions[name]})")
            except Exception as exc:
                self.load_errors[name] = f"{type(exc).__name__}: {exc}"
                print(f"  [ABShadow] challenger {name}: FAILED to load — {exc}")


_LOCK = threading.Lock()


def champion_version(registry: Any, weights_dir: Path, name: str) -> str:
    meta = getattr(registry, "metadata", {}).get(name) or {}
    v = meta.get("version") or meta.get("model_version")
    if v:
        return str(v)
    w = Path(weights_dir) / f"{name}.pt"
    return f"mtime-{int(w.stat().st_mtime)}" if w.exists() else "unknown"


def maybe_shadow(
    background_tasks: Any,
    config: ABShadowConfig,
    challengers: ChallengerRegistry,
    model_name: str,
    features_scaled: np.ndarray,
    champion_score: float,
    champ_version: str,
) -> None:
    """Schedule the challenger score as a background task. Never raises;
    never touches the request path's latency or response."""
    if not config.enabled or model_name not in config.models:
        return
    background_tasks.add_task(
        _run_shadow, config, challengers, model_name,
        features_scaled, champion_score, champ_version,
    )


def _challenger_score(model: torch.nn.Module, name: str, features: np.ndarray) -> float:
    with torch.no_grad():
        out = model(torch.from_numpy(features))
        if name in _PROB_MODELS:
            return float(torch.sigmoid(out).item())
        if name == "anomaly_detection":
            x = torch.from_numpy(features)
            error = float(model.reconstruction_error(x).item())
            return min(1.0, error / (_ANOMALY_THRESHOLD * 2))
        return float(out.flatten()[0].item())


def _run_shadow(
    config: ABShadowConfig,
    challengers: ChallengerRegistry,
    model_name: str,
    features_scaled: np.ndarray,
    champion_score: float,
    champ_version: str,
) -> None:
    """Score challenger + append the shadow row. Failures are logged loudly
    and recorded honestly — never propagated to the request path."""
    record: dict[str, Any] = {
        "ts": time.time(),
        "model": model_name,
        "champion_version": champ_version,
        "champion_score": champion_score,
    }
    model = challengers.models.get(model_name)
    if model is None:
        record["challenger_score"] = None
        record["challenger_version"] = None
        record["error"] = challengers.load_errors.get(model_name, "challenger not loaded")
    else:
        record["challenger_version"] = challengers.versions.get(model_name, "unknown")
        try:
            score = _challenger_score(model, model_name, features_scaled)
            record["challenger_score"] = score
            record["abs_delta"] = abs(score - champion_score)
        except Exception as exc:
            print(f"  [ABShadow] challenger {model_name} scoring failed: {exc}")
            record["challenger_score"] = None
            record["error"] = f"{type(exc).__name__}: {exc}"
    try:
        with _LOCK:
            config.log_dir.mkdir(parents=True, exist_ok=True)
            with open(config.log_dir / f"{model_name}_ab_shadow.jsonl", "a") as f:
                f.write(json.dumps(record) + "\n")
    except Exception as exc:
        print(f"  [ABShadow] shadow log write failed for {model_name}: {exc}")


class ShadowDataUnavailable(RuntimeError):
    """Fail-loud: no (or insufficient) real shadow data for a decision."""


def read_shadow_rows(log_dir: Path | str, model_name: str) -> list[dict[str, Any]]:
    path = Path(log_dir) / f"{model_name}_ab_shadow.jsonl"
    if not path.exists():
        raise ShadowDataUnavailable(
            f"no shadow log at {path} — enable AI_ML_AB_SHADOW_ENABLED and "
            "send real traffic before requesting a comparison or promotion"
        )
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    return rows


def compute_comparison(
    log_dir: Path | str, model_name: str, threshold: float = 0.1,
) -> dict[str, Any]:
    """Comparison summary over REAL shadow rows only."""
    rows = read_shadow_rows(log_dir, model_name)
    scored = [r for r in rows if r.get("challenger_score") is not None]
    errors = len(rows) - len(scored)
    if not scored:
        raise ShadowDataUnavailable(
            f"shadow log for {model_name} has {len(rows)} rows but ZERO "
            f"scored challenger rows ({errors} errors) — no honest comparison"
        )
    deltas = [abs(float(r["challenger_score"]) - float(r["champion_score"])) for r in scored]
    disagree = sum(1 for d in deltas if d > threshold)
    versions = sorted({str(r.get("challenger_version")) for r in scored})
    return {
        "model": model_name,
        "n_shadow_rows": len(rows),
        "n_scored": len(scored),
        "n_challenger_errors": errors,
        "mean_abs_delta": round(sum(deltas) / len(deltas), 6),
        "max_abs_delta": round(max(deltas), 6),
        "disagreement_rate": round(disagree / len(deltas), 6),
        "disagree_threshold": threshold,
        "challenger_versions": versions,
    }
