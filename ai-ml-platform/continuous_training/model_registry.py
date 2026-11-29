"""
Model Registry & Versioning — MLflow-backed (2026-11-30, W2-A)

Tracks model versions, metrics, lineage, and deployment status.
Supports champion-challenger comparison and automatic promotion.

2026-11-30 (W2-A, ml-audit §11 gap item 2): the canonical store is now an
MLflow tracking server (MlflowClient against MLFLOW_TRACKING_URI; compose
service `mlflow`, Postgres backend store). The previous JSON-file catalog
(`model_registry/_catalog.json`) is kept ONLY as a READ-ONLY fallback for
existing pre-migration versions — every fallback read logs a loud
deprecation warning and there is NO dual-write: all writes
(register/promote/challenger) go to MLflow exclusively, or raise
RegistryUnavailableError when no MLflow server is reachable.

Status is stored as MLflow model-version tags (`status` ∈
staging|champion|challenger|archived); the MLflow aliases "champion" and
"challenger" are best-effort mirrors for MLflow-native consumers — the
tags remain the authoritative state so the behavior is identical on any
MLflow >= 2.x server.

Public API (ModelRegistry / ModelVersion) is unchanged from the JSON
implementation; continuous_training/api.py and pipeline.py need no changes.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

# ── MLflow package boundary ──────────────────────────────────────────────────
# The ONLY place the mlflow package is imported. Tests substitute this
# boundary (fake `mlflow` / `mlflow.tracking` / `mlflow.exceptions` modules)
# because no MLflow server exists in the test environment — production code
# itself is never mocked.
try:
    from mlflow.exceptions import MlflowException
    from mlflow.tracking import MlflowClient

    _HAS_MLFLOW = True
except ImportError:  # pragma: no cover - exercised in the fallback tests
    _HAS_MLFLOW = False

    class MlflowException(Exception):  # type: ignore[no-redef]
        """Stand-in so `except MlflowException` stays valid without mlflow."""

    MlflowClient = None  # type: ignore[assignment]


class RegistryUnavailableError(RuntimeError):
    """Raised on any registry WRITE while no MLflow server is available."""


@dataclass
class ModelVersion:
    """A single versioned model artifact."""
    model_name: str
    version: int
    created_at: float
    metrics: dict[str, float]
    training_config: dict[str, Any]
    data_hash: str
    weights_path: str
    status: str = "staging"  # staging | champion | challenger | archived
    promoted_at: float | None = None
    archived_at: float | None = None
    parent_version: int | None = None
    tags: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "model_name": self.model_name,
            "version": self.version,
            "created_at": self.created_at,
            "metrics": self.metrics,
            "training_config": self.training_config,
            "data_hash": self.data_hash,
            "weights_path": self.weights_path,
            "status": self.status,
            "promoted_at": self.promoted_at,
            "archived_at": self.archived_at,
            "parent_version": self.parent_version,
            "tags": self.tags,
        }


# ── MLflow backend ───────────────────────────────────────────────────────────

class _MlflowBackend:
    """MLflow tracking-server backend for the model registry."""

    def __init__(self, tracking_uri: str, experiment_name: str = "continuous-training") -> None:
        self._client = MlflowClient(tracking_uri=tracking_uri)
        # Connectivity probe — fail loudly at construction if the server is
        # unreachable so the facade can fall back to read-only mode.
        self._client.search_registered_models(max_results=1)
        self.experiment_name = experiment_name
        self._experiment_id = self._ensure_experiment()

    def _ensure_experiment(self) -> str:
        exp = self._client.get_experiment_by_name(self.experiment_name)
        if exp is None:
            return self._client.create_experiment(self.experiment_name)
        return exp.experiment_id

    # ── reads ────────────────────────────────────────────────────────────

    def list_models(self) -> list[str]:
        return [m.name for m in self._client.search_registered_models()]

    def list_versions(self, model_name: str) -> list[dict[str, Any]]:
        versions = [
            self._mv_to_dict(mv)
            for mv in self._client.search_model_versions(f"name='{model_name}'")
        ]
        versions.sort(key=lambda d: d["version"])
        return versions

    def get_version(self, model_name: str, version: int) -> dict[str, Any] | None:
        try:
            mv = self._client.get_model_version(model_name, str(version))
        except MlflowException:
            return None
        return self._mv_to_dict(mv)

    def _find_by_status(self, model_name: str, status: str) -> dict[str, Any] | None:
        for v in self.list_versions(model_name):
            if v["status"] == status:
                return v
        return None

    # ── writes ───────────────────────────────────────────────────────────

    def register_model(
        self,
        model_name: str,
        weights_path: Path,
        metrics: dict[str, float],
        training_config: dict[str, Any],
        data_hash: str = "",
        tags: list[str] | None = None,
    ) -> ModelVersion:
        weights_path = Path(weights_path)
        if not data_hash:
            data_hash = ModelRegistry._compute_file_hash(weights_path)

        try:
            self._client.create_registered_model(model_name)
        except MlflowException:
            pass  # already registered

        run = self._client.create_run(
            self._experiment_id,
            tags={"registry.model_name": model_name},
        )
        run_id = run.info.run_id
        for key, value in metrics.items():
            self._client.log_metric(run_id, key, float(value))
        for key, value in training_config.items():
            self._client.log_param(run_id, key, str(value))
        self._client.log_artifact(run_id, str(weights_path), artifact_path="weights")
        self._client.set_terminated(run_id)

        existing = self.list_versions(model_name)
        parent = existing[-1]["version"] if existing else None

        mv = self._client.create_model_version(
            model_name, f"runs:/{run_id}/weights", run_id,
        )

        version_tags = {
            "status": "staging",
            "data_hash": data_hash,
            "training_config": json.dumps(training_config),
            "registry_tags": json.dumps(tags or []),
        }
        if parent is not None:
            version_tags["parent_version"] = str(parent)
        for key, value in version_tags.items():
            self._client.set_model_version_tag(model_name, mv.version, key, value)

        result = self.get_version(model_name, int(mv.version))
        logger.info(
            "[Registry] Registered %s v%s (status=staging) in MLflow",
            model_name, mv.version,
        )
        return ModelVersion(**result)

    def promote_to_champion(self, model_name: str, version: int) -> bool:
        versions = self._client.search_model_versions(f"name='{model_name}'")
        if not any(int(mv.version) == version for mv in versions):
            return False

        now = time.time()
        # Archive current champion
        for mv in versions:
            if (mv.tags or {}).get("status") == "champion":
                self._client.set_model_version_tag(model_name, mv.version, "status", "archived")
                self._client.set_model_version_tag(model_name, mv.version, "archived_at", str(now))

        self._client.set_model_version_tag(model_name, str(version), "status", "champion")
        self._client.set_model_version_tag(model_name, str(version), "promoted_at", str(now))
        # Best-effort MLflow-native alias mirror; tags stay authoritative.
        try:
            self._client.set_registered_model_alias(model_name, "champion", str(version))
        except Exception as exc:  # noqa: BLE001 — alias support varies by server version
            logger.warning(
                "[Registry] MLflow alias 'champion' not set for %s v%s (%s); "
                "the 'status' version tag remains authoritative",
                model_name, version, exc,
            )
        logger.info("[Registry] Promoted %s v%s to champion", model_name, version)
        return True

    def set_challenger(self, model_name: str, version: int) -> bool:
        versions = self._client.search_model_versions(f"name='{model_name}'")
        if not any(int(mv.version) == version for mv in versions):
            return False

        for mv in versions:
            if (mv.tags or {}).get("status") == "challenger":
                self._client.set_model_version_tag(model_name, mv.version, "status", "staging")

        self._client.set_model_version_tag(model_name, str(version), "status", "challenger")
        try:
            self._client.set_registered_model_alias(model_name, "challenger", str(version))
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[Registry] MLflow alias 'challenger' not set for %s v%s (%s); "
                "the 'status' version tag remains authoritative",
                model_name, version, exc,
            )
        logger.info("[Registry] Set %s v%s as challenger", model_name, version)
        return True

    # ── conversion ───────────────────────────────────────────────────────

    def _mv_to_dict(self, mv: Any) -> dict[str, Any]:
        tags = dict(mv.tags or {})
        metrics: dict[str, float] = {}
        run_id = getattr(mv, "run_id", None)
        if run_id:
            try:
                metrics = {
                    k: float(v)
                    for k, v in self._client.get_run(run_id).data.metrics.items()
                }
            except MlflowException:
                metrics = {}

        return {
            "model_name": mv.name,
            "version": int(mv.version),
            "created_at": float(getattr(mv, "creation_timestamp", 0) or 0) / 1000.0,
            "metrics": metrics,
            "training_config": json.loads(tags.get("training_config", "{}")),
            "data_hash": tags.get("data_hash", ""),
            "weights_path": getattr(mv, "source", ""),
            "status": tags.get("status", "staging"),
            "promoted_at": float(tags["promoted_at"]) if "promoted_at" in tags else None,
            "archived_at": float(tags["archived_at"]) if "archived_at" in tags else None,
            "parent_version": int(tags["parent_version"]) if tags.get("parent_version") else None,
            "tags": json.loads(tags.get("registry_tags", "[]")),
        }


# ── Legacy JSON catalog (READ-ONLY fallback) ────────────────────────────────

class _JsonReadOnlyBackend:
    """Read-only view over the legacy JSON-file registry.

    2026-11-30 (W2-A): superseded by the MLflow backend. No write methods
    exist here by design — the legacy catalog must never be written again
    (no silent dual-write).
    """

    def __init__(self, registry_dir: Path) -> None:
        self.registry_dir = Path(registry_dir)
        self._catalog_path = self.registry_dir / "_catalog.json"

    def _load_catalog(self) -> dict[str, list[dict[str, Any]]]:
        if self._catalog_path.exists():
            with open(self._catalog_path) as f:
                return json.load(f)
        return {}

    def list_models(self) -> list[str]:
        return list(self._load_catalog().keys())

    def list_versions(self, model_name: str) -> list[dict[str, Any]]:
        return list(self._load_catalog().get(model_name, []))

    def get_version(self, model_name: str, version: int) -> dict[str, Any] | None:
        for v in self.list_versions(model_name):
            if v["version"] == version:
                return v
        return None

    def find_by_status(self, model_name: str, status: str) -> dict[str, Any] | None:
        for v in self.list_versions(model_name):
            if v.get("status") == status:
                return v
        return None


# ── Facade ───────────────────────────────────────────────────────────────────

class ModelRegistry:
    """Versioned model registry with champion-challenger support.

    Canonical store: MLflow (when ``tracking_uri`` / ``MLFLOW_TRACKING_URI``
    is set and reachable). Otherwise the registry degrades to a READ-ONLY
    view over the legacy JSON catalog and every write raises
    RegistryUnavailableError.
    """

    def __init__(
        self,
        registry_dir: str | Path = "model_registry",
        tracking_uri: str | None = None,
    ) -> None:
        self.registry_dir = Path(registry_dir)
        self._json = _JsonReadOnlyBackend(self.registry_dir)

        uri = tracking_uri or os.environ.get("MLFLOW_TRACKING_URI", "")
        self._mlflow: _MlflowBackend | None = None
        if not uri:
            logger.warning(_READ_ONLY_MSG_NO_URI, self.registry_dir)
        elif not _HAS_MLFLOW:
            logger.warning(_READ_ONLY_MSG_NO_PACKAGE, self.registry_dir)
        else:
            try:
                self._mlflow = _MlflowBackend(uri)
                logger.info("[Registry] Connected to MLflow tracking server at %s", uri)
            except Exception as exc:  # noqa: BLE001 — server down, DNS, auth, etc.
                logger.warning(_READ_ONLY_MSG_UNREACHABLE, uri, exc, self.registry_dir)

    @property
    def read_only(self) -> bool:
        """True when operating on the legacy JSON fallback (no MLflow)."""
        return self._mlflow is None

    def _require_write(self) -> _MlflowBackend:
        if self._mlflow is None:
            raise RegistryUnavailableError(
                "Model registry WRITE rejected: no MLflow tracking server is "
                "configured/reachable (set MLFLOW_TRACKING_URI). The legacy "
                "JSON registry at "
                f"'{self.registry_dir}' is a READ-ONLY fallback since "
                "2026-11-30 (W2-A) and must never be written again."
            )
        return self._mlflow

    # ── writes (MLflow only) ─────────────────────────────────────────────

    def register_model(
        self,
        model_name: str,
        weights_path: Path,
        metrics: dict[str, float],
        training_config: dict[str, Any],
        data_hash: str = "",
        tags: list[str] | None = None,
    ) -> ModelVersion:
        """Register a new model version in MLflow."""
        return self._require_write().register_model(
            model_name, weights_path, metrics, training_config, data_hash, tags,
        )

    def promote_to_champion(self, model_name: str, version: int) -> bool:
        """Promote a model version to champion (production)."""
        return self._require_write().promote_to_champion(model_name, version)

    def set_challenger(self, model_name: str, version: int) -> bool:
        """Set a model version as challenger for A/B testing."""
        return self._require_write().set_challenger(model_name, version)

    # ── reads (MLflow first, loud JSON read-only fallback) ───────────────

    def get_champion(self, model_name: str) -> dict[str, Any] | None:
        """Get the current champion version for a model."""
        if self._mlflow is not None:
            champion = self._mlflow._find_by_status(model_name, "champion")
            if champion is not None:
                return champion
        return self._json_read(model_name, "champion")

    def get_challenger(self, model_name: str) -> dict[str, Any] | None:
        """Get the current challenger version for a model."""
        if self._mlflow is not None:
            challenger = self._mlflow._find_by_status(model_name, "challenger")
            if challenger is not None:
                return challenger
        return self._json_read(model_name, "challenger")

    def get_version(self, model_name: str, version: int) -> dict[str, Any] | None:
        """Get a specific model version."""
        if self._mlflow is not None:
            mv = self._mlflow.get_version(model_name, version)
            if mv is not None:
                return mv
        found = self._json.get_version(model_name, version)
        if found is not None:
            self._log_json_fallback(model_name)
        return found

    def list_versions(self, model_name: str) -> list[dict[str, Any]]:
        """List all versions of a model."""
        versions = self._mlflow.list_versions(model_name) if self._mlflow else []
        if versions:
            return versions
        legacy = self._json.list_versions(model_name)
        if legacy:
            self._log_json_fallback(model_name)
        return legacy

    def list_models(self) -> list[str]:
        """List all registered model names (MLflow ∪ legacy JSON)."""
        names = set(self._mlflow.list_models()) if self._mlflow else set()
        legacy_only = [m for m in self._json.list_models() if m not in names]
        for m in legacy_only:
            self._log_json_fallback(m)
        return sorted(names | set(legacy_only))

    def _json_read(self, model_name: str, status: str) -> dict[str, Any] | None:
        found = self._json.find_by_status(model_name, status)
        if found is not None:
            self._log_json_fallback(model_name)
        return found

    def _log_json_fallback(self, model_name: str) -> None:
        logger.warning(
            "DEPRECATED READ (2026-11-30, W2-A): model '%s' served from the "
            "legacy JSON registry at '%s' — re-register it in MLflow; the "
            "JSON catalog is read-only and will be removed.",
            model_name, self.registry_dir,
        )

    # ── comparison / promotion logic (storage-agnostic) ──────────────────

    def compare_versions(
        self,
        model_name: str,
        version_a: int,
        version_b: int,
        primary_metric: str = "auc",
    ) -> dict[str, Any]:
        """Compare two model versions."""
        va = self.get_version(model_name, version_a)
        vb = self.get_version(model_name, version_b)

        if va is None or vb is None:
            return {"error": "Version not found"}

        metric_a = va["metrics"].get(primary_metric, 0.0)
        metric_b = vb["metrics"].get(primary_metric, 0.0)

        return {
            "model_name": model_name,
            "version_a": version_a,
            "version_b": version_b,
            "primary_metric": primary_metric,
            f"v{version_a}_{primary_metric}": metric_a,
            f"v{version_b}_{primary_metric}": metric_b,
            "improvement": round(metric_b - metric_a, 6),
            "improvement_pct": round(
                (metric_b - metric_a) / max(abs(metric_a), 1e-8) * 100, 2
            ),
            "winner": f"v{version_b}" if metric_b > metric_a else f"v{version_a}",
        }

    def auto_promote(
        self,
        model_name: str,
        min_improvement: float = 0.01,
        primary_metric: str = "auc",
    ) -> dict[str, Any]:
        """Automatically promote challenger if it beats champion by min_improvement."""
        champion = self.get_champion(model_name)
        challenger = self.get_challenger(model_name)

        if champion is None and challenger is None:
            latest = self.list_versions(model_name)
            if latest:
                self.promote_to_champion(model_name, latest[-1]["version"])
                return {
                    "action": "promoted_first",
                    "version": latest[-1]["version"],
                }
            return {"action": "no_models"}

        if champion is None and challenger is not None:
            self.promote_to_champion(model_name, challenger["version"])
            return {
                "action": "promoted_challenger_no_champion",
                "version": challenger["version"],
            }

        if challenger is None:
            return {"action": "no_challenger"}

        champ_metric = champion["metrics"].get(primary_metric, 0.0)
        chall_metric = challenger["metrics"].get(primary_metric, 0.0)
        improvement = chall_metric - champ_metric

        if improvement >= min_improvement:
            self.promote_to_champion(model_name, challenger["version"])
            return {
                "action": "promoted",
                "version": challenger["version"],
                "improvement": round(improvement, 6),
            }

        return {
            "action": "kept_champion",
            "champion_version": champion["version"],
            "challenger_version": challenger["version"],
            "improvement": round(improvement, 6),
            "required": min_improvement,
        }

    @staticmethod
    def _compute_file_hash(path: Path, chunk_size: int = 8192) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while chunk := f.read(chunk_size):
                h.update(chunk)
        return h.hexdigest()[:16]


# ── Loud fallback messages (single source) ──────────────────────────────────

_READ_ONLY_MSG_NO_URI = (
    "DEPRECATED MODE (2026-11-30, W2-A): MLFLOW_TRACKING_URI is not set — "
    "model registry is READ-ONLY over the legacy JSON catalog at '%s'. "
    "All writes (register/promote/challenger) will raise "
    "RegistryUnavailableError. Point MLFLOW_TRACKING_URI at the platform "
    "MLflow server (compose service 'mlflow', port 5000) for writes."
)
_READ_ONLY_MSG_NO_PACKAGE = (
    "DEPRECATED MODE (2026-11-30, W2-A): MLFLOW_TRACKING_URI is set but the "
    "'mlflow' package is not installed — model registry is READ-ONLY over "
    "the legacy JSON catalog at '%s'; all writes will raise "
    "RegistryUnavailableError."
)
_READ_ONLY_MSG_UNREACHABLE = (
    "DEPRECATED MODE (2026-11-30, W2-A): MLflow tracking server at '%s' is "
    "unreachable (%s) — model registry is READ-ONLY over the legacy JSON "
    "catalog at '%s'; all writes will raise RegistryUnavailableError."
)
