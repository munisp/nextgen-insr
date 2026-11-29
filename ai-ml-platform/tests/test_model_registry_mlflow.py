"""
2026-11-30 (W2-A): tests for the MLflow migration of
continuous_training/model_registry.py (ml-audit §11 gap item 2).

Contract pinned here:

  - With an MLflow server configured, ALL registry state lives in MLflow:
    register assigns monotonically increasing integer versions, metrics come
    back from the run, status transitions (champion/challenger/archived) are
    stored as version tags, and the legacy JSON catalog is NEVER written
    (no silent dual-write — verified by hashing _catalog.json across ops).
  - With no MLflow server (no URI / package missing / server unreachable)
    the registry is READ-ONLY over the legacy JSON catalog: reads of
    pre-migration versions still work and log a loud deprecation warning,
    while every write raises RegistryUnavailableError.
  - With MLflow active, a model that exists ONLY in the legacy JSON catalog
    still resolves for reads (migration bridge) with a loud deprecation log.

Mocking policy: no MLflow server exists in the test environment, so the
`mlflow` PACKAGE boundary is substituted in sys.modules before import
(mlflow / mlflow.tracking / mlflow.exceptions with an in-memory
MlflowClient). None of the registry code under test is mocked — the double
implements the real MlflowClient method surface with real state transitions.

Runnable with plain `python -m unittest` or `python -m pytest`.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import logging
import sys
import tempfile
import types
import unittest
from pathlib import Path

_PLATFORM_ROOT = Path(__file__).resolve().parent.parent
if str(_PLATFORM_ROOT) not in sys.path:
    sys.path.insert(0, str(_PLATFORM_ROOT))


# ── Fake mlflow package boundary ─────────────────────────────────────────────

class _FakeMlflowException(Exception):
    """Single shared stand-in for mlflow.exceptions.MlflowException.

    Defined ONCE at module level so the exception raised by the fake client
    is always the same class the (reloaded) registry module catches.
    """

    def __init__(self, message: str = "", error_code: str | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code


class _FakeRunData:
    def __init__(self) -> None:
        self.metrics: dict[str, float] = {}
        self.params: dict[str, str] = {}


class _FakeRun:
    def __init__(self, run_id: str, experiment_id: str, tags: dict) -> None:
        self.info = types.SimpleNamespace(
            run_id=run_id, experiment_id=experiment_id, status="RUNNING",
        )
        self.data = _FakeRunData()
        self.tags = dict(tags or {})


class _FakeMlflowClient:
    """In-memory test double of mlflow.tracking.MlflowClient (package boundary)."""

    # Set by tests to simulate an unreachable server at construction time.
    fail_on_connect = False

    def __init__(self, tracking_uri: str | None = None, **_: object) -> None:
        self.tracking_uri = tracking_uri
        self._models: dict[str, dict[str, dict]] = {}
        self._experiments: dict[str, str] = {}
        self._runs: dict[str, _FakeRun] = {}
        self._aliases: dict[tuple[str, str], str] = {}
        self._version_counters: dict[str, int] = {}
        self._run_counter = 0
        self._created_at_ms = 1_700_000_000_000

    # ── probe / experiments ──────────────────────────────────────────────

    def search_registered_models(self, max_results: int = 100, **_):
        if self.fail_on_connect:
            raise _fake_exceptions.MlflowException("connection refused (simulated)")
        return [
            types.SimpleNamespace(name=name)
            for name in sorted(self._models)[:max_results]
        ]

    def get_experiment_by_name(self, name: str):
        if name in self._experiments:
            return types.SimpleNamespace(
                name=name, experiment_id=self._experiments[name],
            )
        return None

    def create_experiment(self, name: str) -> str:
        exp_id = str(len(self._experiments) + 1)
        self._experiments[name] = exp_id
        return exp_id

    # ── runs ─────────────────────────────────────────────────────────────

    def create_run(self, experiment_id: str, tags: dict | None = None):
        self._run_counter += 1
        run = _FakeRun(f"run-{self._run_counter}", experiment_id, tags or {})
        self._runs[run.info.run_id] = run
        return run

    def log_metric(self, run_id: str, key: str, value: float) -> None:
        self._runs[run_id].data.metrics[key] = float(value)

    def log_param(self, run_id: str, key: str, value: str) -> None:
        self._runs[run_id].data.params[key] = str(value)

    def log_artifact(self, run_id: str, local_path: str, artifact_path: str | None = None) -> None:
        run = self._runs[run_id]
        artifacts = run.tags.setdefault("_artifacts", [])
        artifacts.append((local_path, artifact_path))

    def set_terminated(self, run_id: str, status: str = "FINISHED") -> None:
        self._runs[run_id].info.status = status

    def get_run(self, run_id: str):
        if run_id not in self._runs:
            raise _fake_exceptions.MlflowException(f"Run {run_id} not found")
        return self._runs[run_id]

    # ── registered models / versions ─────────────────────────────────────

    def create_registered_model(self, name: str) -> None:
        if name in self._models:
            raise _fake_exceptions.MlflowException(
                f"Registered model '{name}' already exists",
                error_code="RESOURCE_ALREADY_EXISTS",
            )
        self._models[name] = {}
        self._version_counters[name] = 0

    def create_model_version(self, name: str, source: str, run_id: str | None = None):
        if name not in self._models:
            raise _fake_exceptions.MlflowException(f"Registered model '{name}' not found")
        self._version_counters[name] += 1
        version = str(self._version_counters[name])
        self._created_at_ms += 1
        mv = types.SimpleNamespace(
            name=name, version=version, source=source, run_id=run_id,
            tags={}, creation_timestamp=self._created_at_ms,
        )
        self._models[name][version] = mv
        return mv

    def get_model_version(self, name: str, version: str):
        try:
            return self._models[name][str(version)]
        except KeyError:
            raise _fake_exceptions.MlflowException(
                f"Model version {name}/{version} not found",
            ) from None

    def search_model_versions(self, filter_string: str = "", **_):
        name = None
        for part in filter_string.split(" and "):
            part = part.strip()
            if part.startswith("name") and "=" in part:
                name = part.split("=", 1)[1].strip().strip("'").strip('"')
        out = []
        for model_name, versions in self._models.items():
            if name is not None and model_name != name:
                continue
            out.extend(versions.values())
        return out

    def set_model_version_tag(self, name: str, version: str, key: str, value: str) -> None:
        self._models[name][str(version)].tags[key] = str(value)

    def set_registered_model_alias(self, name: str, alias: str, version: str) -> None:
        self._aliases[(name, alias)] = str(version)


def _build_fake_mlflow_modules() -> dict[str, types.ModuleType]:
    """Construct fake `mlflow`, `mlflow.tracking`, `mlflow.exceptions` modules."""
    exceptions_mod = types.ModuleType("mlflow.exceptions")
    exceptions_mod.MlflowException = _FakeMlflowException

    tracking_mod = types.ModuleType("mlflow.tracking")
    tracking_mod.MlflowClient = _FakeMlflowClient

    mlflow_mod = types.ModuleType("mlflow")
    mlflow_mod.tracking = tracking_mod
    mlflow_mod.exceptions = exceptions_mod

    return {
        "mlflow": mlflow_mod,
        "mlflow.tracking": tracking_mod,
        "mlflow.exceptions": exceptions_mod,
    }


_fake_exceptions = sys.modules.get("mlflow.exceptions") or types.SimpleNamespace(MlflowException=_FakeMlflowException)


# ── Test harness ─────────────────────────────────────────────────────────────

class _RegistryTestBase(unittest.TestCase):
    """Installs the fake mlflow package and reloads the module under test."""

    def setUp(self) -> None:
        _FakeMlflowClient.fail_on_connect = False
        self._saved_modules = {
            name: sys.modules.get(name)
            for name in ("mlflow", "mlflow.tracking", "mlflow.exceptions")
        }
        sys.modules.update(_build_fake_mlflow_modules())

        import continuous_training.model_registry as registry_module

        self.registry_module = importlib.reload(registry_module)

        self._tmpdir = tempfile.TemporaryDirectory()
        self.registry_dir = Path(self._tmpdir.name) / "model_registry"
        self.registry_dir.mkdir(parents=True)
        self.weights_file = Path(self._tmpdir.name) / "fraud_detection.pt"
        self.weights_file.write_bytes(b"fake-weights-for-registry-tests")

    def tearDown(self) -> None:
        for name, mod in self._saved_modules.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
        importlib.reload(self.registry_module)
        self._tmpdir.cleanup()

    def _make_registry(self, **kwargs):
        return self.registry_module.ModelRegistry(
            registry_dir=self.registry_dir,
            tracking_uri="http://mlflow-test:5000",
            **kwargs,
        )

    def _write_legacy_catalog(self, catalog: dict) -> Path:
        path = self.registry_dir / "_catalog.json"
        path.write_text(json.dumps(catalog, indent=2))
        return path

    @staticmethod
    def _legacy_entry(version: int, status: str, metric: float = 0.9) -> dict:
        return {
            "model_name": "legacy_model", "version": version,
            "created_at": 1700000000.0, "metrics": {"auc": metric},
            "training_config": {"n_epochs": 5}, "data_hash": "abc123",
            "weights_path": f"model_registry/legacy_model/v{version}/legacy_model.pt",
            "status": status, "promoted_at": None, "archived_at": None,
            "parent_version": version - 1 if version > 1 else None,
            "tags": ["initial_training"],
        }


class TestMlflowBackend(_RegistryTestBase):
    """MLflow-active behavior (fake package boundary, real registry code)."""

    def test_registry_is_writable_with_mlflow(self) -> None:
        registry = self._make_registry()
        self.assertFalse(registry.read_only)

    def test_register_assigns_monotonic_versions(self) -> None:
        registry = self._make_registry()
        v1 = registry.register_model(
            "fraud_detection", self.weights_file,
            metrics={"auc": 0.91}, training_config={"n_epochs": 10},
        )
        v2 = registry.register_model(
            "fraud_detection", self.weights_file,
            metrics={"auc": 0.93}, training_config={"n_epochs": 20},
        )
        self.assertEqual((v1.version, v2.version), (1, 2))
        self.assertEqual(v1.status, "staging")
        self.assertEqual(v2.parent_version, 1)
        self.assertIsNone(v1.parent_version)

    def test_register_round_trips_metrics_config_and_hash(self) -> None:
        registry = self._make_registry()
        mv = registry.register_model(
            "fraud_detection", self.weights_file,
            metrics={"auc": 0.91, "f1": 0.83},
            training_config={"n_epochs": 10, "lr": 0.001},
            tags=["continuous_training", "run_1"],
        )
        fetched = registry.get_version("fraud_detection", mv.version)
        self.assertIsNotNone(fetched)
        self.assertEqual(fetched["metrics"], {"auc": 0.91, "f1": 0.83})
        self.assertEqual(fetched["training_config"]["n_epochs"], 10)
        self.assertEqual(fetched["training_config"]["lr"], 0.001)
        self.assertEqual(fetched["tags"], ["continuous_training", "run_1"])
        self.assertEqual(
            fetched["data_hash"],
            hashlib.sha256(b"fake-weights-for-registry-tests").hexdigest()[:16],
        )
        self.assertTrue(fetched["weights_path"].startswith("runs:/"))

    def test_promote_to_champion_archives_previous(self) -> None:
        registry = self._make_registry()
        for auc in (0.90, 0.92):
            registry.register_model(
                "fraud_detection", self.weights_file,
                metrics={"auc": auc}, training_config={},
            )
        self.assertTrue(registry.promote_to_champion("fraud_detection", 1))
        self.assertTrue(registry.promote_to_champion("fraud_detection", 2))

        champion = registry.get_champion("fraud_detection")
        self.assertEqual(champion["version"], 2)
        self.assertIsNotNone(champion["promoted_at"])
        v1 = registry.get_version("fraud_detection", 1)
        self.assertEqual(v1["status"], "archived")
        self.assertIsNotNone(v1["archived_at"])

    def test_promote_unknown_version_returns_false(self) -> None:
        registry = self._make_registry()
        registry.register_model(
            "fraud_detection", self.weights_file, metrics={}, training_config={},
        )
        self.assertFalse(registry.promote_to_champion("fraud_detection", 99))

    def test_set_challenger_swaps(self) -> None:
        registry = self._make_registry()
        for _ in range(3):
            registry.register_model(
                "fraud_detection", self.weights_file, metrics={}, training_config={},
            )
        self.assertTrue(registry.set_challenger("fraud_detection", 2))
        self.assertTrue(registry.set_challenger("fraud_detection", 3))
        self.assertEqual(registry.get_challenger("fraud_detection")["version"], 3)
        self.assertEqual(registry.get_version("fraud_detection", 2)["status"], "staging")
        self.assertFalse(registry.set_challenger("fraud_detection", 42))

    def test_list_models_and_versions(self) -> None:
        registry = self._make_registry()
        for name in ("fraud_detection", "churn_prediction"):
            registry.register_model(
                name, self.weights_file, metrics={"auc": 0.9}, training_config={},
            )
        self.assertEqual(registry.list_models(), ["churn_prediction", "fraud_detection"])
        self.assertEqual(
            [v["version"] for v in registry.list_versions("fraud_detection")], [1],
        )

    def test_compare_versions(self) -> None:
        registry = self._make_registry()
        registry.register_model(
            "m", self.weights_file, metrics={"auc": 0.90}, training_config={},
        )
        registry.register_model(
            "m", self.weights_file, metrics={"auc": 0.93}, training_config={},
        )
        result = registry.compare_versions("m", 1, 2, primary_metric="auc")
        self.assertEqual(result["winner"], "v2")
        self.assertAlmostEqual(result["improvement"], 0.03, places=4)
        self.assertEqual(
            registry.compare_versions("m", 1, 99), {"error": "Version not found"},
        )

    def test_auto_promote_paths(self) -> None:
        registry = self._make_registry()
        # First model → promoted_first
        registry.register_model(
            "m", self.weights_file, metrics={"auc": 0.90}, training_config={},
        )
        result = registry.auto_promote("m")
        self.assertEqual(result["action"], "promoted_first")
        self.assertEqual(registry.get_champion("m")["version"], 1)

        # Challenger below threshold → kept_champion
        registry.register_model(
            "m", self.weights_file, metrics={"auc": 0.901}, training_config={},
        )
        registry.set_challenger("m", 2)
        result = registry.auto_promote("m", min_improvement=0.01)
        self.assertEqual(result["action"], "kept_champion")

        # Challenger above threshold → promoted
        registry.register_model(
            "m", self.weights_file, metrics={"auc": 0.95}, training_config={},
        )
        registry.set_challenger("m", 3)
        result = registry.auto_promote("m", min_improvement=0.01)
        self.assertEqual(result["action"], "promoted")
        self.assertEqual(registry.get_champion("m")["version"], 3)
        self.assertEqual(registry.auto_promote("m")["action"], "no_challenger")
        self.assertEqual(registry.auto_promote("missing")["action"], "no_models")

    def test_no_dual_write_to_json_catalog(self) -> None:
        """Writes go to MLflow ONLY — the legacy catalog must stay untouched."""
        catalog_path = self._write_legacy_catalog(
            {"legacy_model": [self._legacy_entry(1, "champion")]},
        )
        before = hashlib.sha256(catalog_path.read_bytes()).hexdigest()

        registry = self._make_registry()
        registry.register_model(
            "new_model", self.weights_file,
            metrics={"auc": 0.9}, training_config={"n_epochs": 1},
        )
        registry.promote_to_champion("new_model", 1)
        registry.set_challenger("new_model", 1)

        after = hashlib.sha256(catalog_path.read_bytes()).hexdigest()
        self.assertEqual(before, after, "legacy JSON catalog was modified — dual-write!")

    def test_model_level_json_fallback_with_mlflow_active(self) -> None:
        """Pre-migration models only in JSON still resolve for reads (loud)."""
        self._write_legacy_catalog(
            {"legacy_model": [
                self._legacy_entry(1, "archived", 0.88),
                self._legacy_entry(2, "champion", 0.91),
            ]},
        )
        registry = self._make_registry()
        with self.assertLogs("continuous_training.model_registry", level="WARNING") as cm:
            champion = registry.get_champion("legacy_model")
        self.assertEqual(champion["version"], 2)
        self.assertTrue(any("DEPRECATED READ" in m for m in cm.output))
        self.assertIn("legacy_model", registry.list_models())
        versions = registry.list_versions("legacy_model")
        self.assertEqual([v["version"] for v in versions], [1, 2])


class TestReadOnlyJsonFallback(_RegistryTestBase):
    """No MLflow server → read-only legacy catalog, writes rejected loudly."""

    def _seed_legacy(self) -> Path:
        return self._write_legacy_catalog(
            {"legacy_model": [
                self._legacy_entry(1, "archived", 0.88),
                self._legacy_entry(2, "champion", 0.91),
            ]},
        )

    def test_no_tracking_uri_read_only(self) -> None:
        self._seed_legacy()
        with self.assertLogs("continuous_training.model_registry", level="WARNING") as cm:
            registry = self.registry_module.ModelRegistry(registry_dir=self.registry_dir)
        self.assertTrue(registry.read_only)
        self.assertTrue(any("DEPRECATED MODE" in m for m in cm.output))
        self.assertTrue(any("MLFLOW_TRACKING_URI" in m for m in cm.output))

        self.assertEqual(registry.list_models(), ["legacy_model"])
        self.assertEqual(registry.get_champion("legacy_model")["version"], 2)
        self.assertEqual(registry.get_version("legacy_model", 1)["status"], "archived")

    def test_unreachable_server_read_only(self) -> None:
        self._seed_legacy()
        _FakeMlflowClient.fail_on_connect = True
        with self.assertLogs("continuous_training.model_registry", level="WARNING") as cm:
            registry = self._make_registry()
        self.assertTrue(registry.read_only)
        self.assertTrue(any("unreachable" in m for m in cm.output))

    def test_writes_raise_registry_unavailable(self) -> None:
        self._seed_legacy()
        registry = self.registry_module.ModelRegistry(registry_dir=self.registry_dir)
        with self.assertRaises(self.registry_module.RegistryUnavailableError):
            registry.register_model(
                "x", self.weights_file, metrics={}, training_config={},
            )
        with self.assertRaises(self.registry_module.RegistryUnavailableError):
            registry.promote_to_champion("legacy_model", 2)
        with self.assertRaises(self.registry_module.RegistryUnavailableError):
            registry.set_challenger("legacy_model", 2)

    def test_compare_and_list_work_read_only(self) -> None:
        self._seed_legacy()
        registry = self.registry_module.ModelRegistry(registry_dir=self.registry_dir)
        result = registry.compare_versions("legacy_model", 1, 2)
        self.assertEqual(result["winner"], "v2")
        self.assertEqual(len(registry.list_versions("legacy_model")), 2)


if __name__ == "__main__":
    logging.basicConfig(level=logging.DEBUG)
    unittest.main()
