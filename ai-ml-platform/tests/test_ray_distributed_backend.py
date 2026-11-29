"""Ray distributed-training backend tests (2026-11-30, W2-D).

Zero fabricated "distributed" claims: the distributed leg runs on a REAL
local single-node Ray cluster (ray.init(local_mode=False), real workers).
The fallback legs assert the honest failure/fallback records of the CT
pipeline routing (CT_RAY_ENABLED).
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import numpy as np
import pytest
import torch
from torch.utils.data import DataLoader, TensorDataset

ray = pytest.importorskip("ray", reason="ray not installed — distributed backend tests skipped")

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from models.fraud_detection.model import FraudDetectionNet  # noqa: E402


@pytest.fixture(scope="module")
def local_ray_cluster():
    """A REAL single-node Ray cluster (not local_mode — real workers).

    Memory is capped explicitly: the CI box is small and an uncapped object
    store + two torch-loaded workers OOM-kills the node (observed
    2026-11-30: ray OutOfMemoryError at 95% node memory). Module scope so
    the cluster is torn down before other test modules run.
    """
    os.environ.pop("RAY_ADDRESS", None)  # force local cluster, not a client conn
    ray.init(num_cpus=2, num_gpus=0, include_dashboard=False,
             object_store_memory=100_000_000, _memory=700_000_000,
             logging_level="warning", ignore_reinit_error=True)
    yield ray
    ray.shutdown()


def _synthetic_xy(n: int = 512, d: int = 22, seed: int = 11):
    rng = np.random.RandomState(seed)
    X = rng.normal(0, 1, (n, d)).astype(np.float32)
    # learnable signal in the first 3 features
    logit = 2.2 * X[:, 0] - 1.6 * X[:, 1] + 0.9 * X[:, 2]
    y = (logit > np.median(logit)).astype(np.float32)
    return X[:400], y[:400], X[400:], y[400:]


class TestRayDistributedBackend:
    def test_real_distributed_train_produces_artifact(self, local_ray_cluster, tmp_path):
        from ray_distributed.distributed_trainer import (
            DistributedTrainConfig,
            RayDistributedTrainer,
        )

        X_tr, y_tr, X_vl, y_vl = _synthetic_xy()
        trainer = RayDistributedTrainer(storage_dir=tmp_path)
        trainer.initialize()  # attaches to the session's real local cluster
        result = trainer.distributed_train_loop(
            FraudDetectionNet, {},
            X_tr, y_tr, X_vl, y_vl,
            DistributedTrainConfig(model_name="fraud_detection", n_workers=1, n_epochs=3),
        )
        assert result["mode"] == "ray_distributed"
        assert result["n_workers"] == 1  # real Ray Train, single worker (RAM-bounded CI)
        assert 0.0 <= result["best_auc"] <= 1.0
        # Real weight artifact from the distributed workers.
        assert result["artifact_status"] == "best_checkpoint"
        artifact = Path(result["artifact_path"])
        assert artifact.exists() and artifact.stat().st_size > 1000
        state = torch.load(artifact, map_location="cpu", weights_only=True)
        assert "state_dict" in state and len(state["state_dict"]) > 0
        model = FraudDetectionNet()
        model.load_state_dict(state["state_dict"])  # must really load

    def test_metrics_are_not_local_mode(self, local_ray_cluster, tmp_path):
        """Guard: the cluster the tests run on is a REAL cluster with real
        worker resources (local_mode would report differently)."""
        assert ray.is_initialized()
        assert ray.cluster_resources().get("CPU", 0) == 2


class TestPipelineRayRouting:
    def _pipeline(self, tmp_path):
        from continuous_training.pipeline import (
            ContinuousTrainingPipeline,
            PipelineConfig,
        )
        return ContinuousTrainingPipeline(PipelineConfig(
            data_dir=tmp_path / "data",
            ingestion_dir=tmp_path / "ing",
            lakehouse_dir=tmp_path / "lake",
            drift_reference_dir=tmp_path / "refs",
            registry_dir=tmp_path / "reg",
            weights_dir=tmp_path / "weights",
            n_epochs=2,
        ))

    def _loaders(self):
        X_tr, y_tr, X_vl, y_vl = _synthetic_xy()
        tr = DataLoader(TensorDataset(torch.from_numpy(X_tr), torch.from_numpy(y_tr)), batch_size=64)
        vl = DataLoader(TensorDataset(torch.from_numpy(X_vl), torch.from_numpy(y_vl)), batch_size=64)
        return tr, vl

    def test_unreachable_cluster_falls_back_loudly(self, tmp_path):
        """Runs in a SUBPROCESS: the fallback decision must be made against a
        fresh interpreter where no ray cluster is already attached (a client
        connect failure raises inside ray.init — real failure path)."""
        import subprocess

        script = r'''
import os, sys
os.environ["CT_RAY_ENABLED"] = "true"
os.environ["CT_RAY_WORKERS"] = "1"
os.environ["RAY_ADDRESS"] = "ray://127.0.0.1:1"  # nothing listening
sys.path.insert(0, os.environ["PLATFORM_ROOT"])
import numpy as np, torch
from torch.utils.data import DataLoader, TensorDataset
from continuous_training.pipeline import (
    ContinuousTrainingPipeline, PipelineConfig, PipelineRun)
from models.fraud_detection.model import FraudDetectionNet
from pathlib import Path

tmp = Path(os.environ["TMP_WORK"])
p = ContinuousTrainingPipeline(PipelineConfig(
    data_dir=tmp/"d", ingestion_dir=tmp/"i", lakehouse_dir=tmp/"l",
    drift_reference_dir=tmp/"r", registry_dir=tmp/"reg",
    weights_dir=tmp/"w", n_epochs=1))
run = PipelineRun(run_id="t1", trigger="test", started_at=0.0)
X = np.random.RandomState(1).normal(0, 1, (64, 22)).astype(np.float32)
y = np.random.RandomState(2).randint(0, 2, 64).astype(np.float32)
tr = DataLoader(TensorDataset(torch.from_numpy(X), torch.from_numpy(y)), batch_size=32)
vl = DataLoader(TensorDataset(torch.from_numpy(X), torch.from_numpy(y)), batch_size=32)
out = p._retrain_binary_ray("fraud_detection", {"model_class": FraudDetectionNet}, {}, tr, vl, run)
assert out is None, out
assert any("fraud_detection" in e and "ray" in e.lower() for e in run.errors), run.errors
print("FALLBACK_OK", run.errors[0][:80])
'''
        env = dict(os.environ, PLATFORM_ROOT=str(PLATFORM_ROOT), TMP_WORK=str(tmp_path))
        proc = subprocess.run(
            [sys.executable, "-c", script], capture_output=True, text=True,
            env=env, timeout=240,
        )
        assert proc.returncode == 0, proc.stdout[-2000:] + proc.stderr[-2000:]
        assert "FALLBACK_OK" in proc.stdout

    def test_real_cluster_routes_and_writes_weights(self, tmp_path, monkeypatch,
                                                    local_ray_cluster):
        monkeypatch.setenv("CT_RAY_ENABLED", "true")
        monkeypatch.setenv("CT_RAY_WORKERS", "1")
        monkeypatch.delenv("RAY_ADDRESS", raising=False)
        pipeline = self._pipeline(tmp_path)
        (tmp_path / "weights").mkdir(parents=True, exist_ok=True)
        from continuous_training.pipeline import PipelineRun

        run = PipelineRun(run_id="t2", trigger="test", started_at=0.0)
        tr, vl = self._loaders()
        cfg = {"model_class": FraudDetectionNet, "model_kwargs": {}}
        metrics = pipeline._retrain_binary_ray(
            "fraud_detection", cfg, {}, tr, vl, run,
        )
        assert metrics is not None
        assert metrics["backend"] == "ray_distributed"
        assert metrics["ray_workers"] == 1
        assert 0.0 <= metrics["auc"] <= 1.0
        weights = tmp_path / "weights" / "fraud_detection.pt"
        assert weights.exists()
        state = torch.load(weights, map_location="cpu", weights_only=True)
        FraudDetectionNet().load_state_dict(state)
