"""
ONNX Model Export and Serving

Exports trained PyTorch models to ONNX format for:
- CPU-optimized inference via ONNX Runtime
- Cross-platform deployment
- Quantization for edge devices
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn

try:
    import onnx
    HAS_ONNX = True
except ImportError:
    HAS_ONNX = False

# 2026-11-30 (W2-A): decouple the inference/benchmark dependency (onnxruntime)
# from the export-validation dependency (onnx) — benchmarking the vendored
# ONNX models does not require the `onnx` package.
try:
    import onnxruntime as ort
    HAS_ORT = True
except ImportError:
    HAS_ORT = False


def export_to_onnx(
    model: nn.Module,
    input_shape: tuple[int, ...],
    save_path: str | Path,
    model_name: str = "model",
    opset_version: int = 17,
) -> Path:
    """Export a PyTorch model to ONNX format."""
    save_path = Path(save_path)
    save_path.parent.mkdir(parents=True, exist_ok=True)

    model.eval()
    dummy_input = torch.randn(1, *input_shape)

    torch.onnx.export(
        model,
        dummy_input,
        str(save_path),
        export_params=True,
        opset_version=opset_version,
        do_constant_folding=True,
        input_names=["input"],
        output_names=["output"],
        dynamic_axes={
            "input": {0: "batch_size"},
            "output": {0: "batch_size"},
        },
    )

    print(f"  [ONNX] Exported {model_name} -> {save_path}")

    # Validate
    if HAS_ONNX:
        onnx_model = onnx.load(str(save_path))
        onnx.checker.check_model(onnx_model)
        print(f"  [ONNX] Validation passed for {model_name}")

    return save_path


class ONNXInferenceEngine:
    """ONNX Runtime inference engine for serving models."""

    def __init__(self, model_path: str | Path) -> None:
        if not HAS_ORT:
            raise RuntimeError("onnxruntime not installed")

        self.model_path = Path(model_path)
        sess_options = ort.SessionOptions()
        sess_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        sess_options.intra_op_num_threads = 4

        self.session = ort.InferenceSession(
            str(model_path),
            sess_options,
            providers=["CPUExecutionProvider"],
        )
        self.input_name = self.session.get_inputs()[0].name
        self.output_names = [o.name for o in self.session.get_outputs()]

    def predict(self, features: np.ndarray) -> np.ndarray:
        """Run inference on a batch of features."""
        if features.ndim == 1:
            features = features.reshape(1, -1)
        features = features.astype(np.float32)

        outputs = self.session.run(
            self.output_names,
            {self.input_name: features},
        )
        return outputs[0]

    def predict_proba(self, features: np.ndarray) -> np.ndarray:
        """Return sigmoid probability for binary classification."""
        logits = self.predict(features)
        return 1.0 / (1.0 + np.exp(-logits))

    def benchmark(
        self,
        n_samples: int = 1000,
        input_dim: int = 22,
        batch_size: int = 32,
        n_runs: int = 200,
        warmup_runs: int = 20,
    ) -> dict[str, float]:
        """Benchmark inference latency with real per-run p50/p95.

        2026-11-30 (W2-A, ml-audit §11 gap item 10): previously this measured
        only one aggregate batch (no percentiles). Now it times `n_runs`
        individual batches of `batch_size` after `warmup_runs` warmup calls
        and reports measured p50/p95/p99 per-batch latency, alongside the
        legacy aggregate keys (kept for backwards compatibility).
        """
        import time

        rng = np.random.default_rng(42)
        dummy = rng.standard_normal((n_samples, input_dim)).astype(np.float32)
        batch = dummy[:batch_size]

        # Warmup (untimed) — lets ONNXRuntime finish graph optimization.
        for _ in range(warmup_runs):
            self.predict(batch)

        # Timed runs — one latency sample per call.
        latencies_ms: list[float] = []
        for _ in range(n_runs):
            start = time.perf_counter()
            self.predict(batch)
            latencies_ms.append((time.perf_counter() - start) * 1000.0)

        lat = np.sort(np.asarray(latencies_ms))

        def pct(p: float) -> float:
            # Nearest-rank percentile over measured run latencies.
            idx = min(len(lat) - 1, max(0, int(np.ceil(p / 100.0 * len(lat))) - 1))
            return round(float(lat[idx]), 4)

        # Legacy aggregate measurement (full n_samples batch, one call).
        start = time.perf_counter()
        self.predict(dummy)
        elapsed = time.perf_counter() - start

        return {
            "batch_size": batch_size,
            "n_runs": n_runs,
            "warmup_runs": warmup_runs,
            "latency_p50_ms": pct(50),
            "latency_p95_ms": pct(95),
            "latency_p99_ms": pct(99),
            "latency_mean_ms": round(float(lat.mean()), 4),
            "latency_min_ms": round(float(lat[0]), 4),
            "latency_max_ms": round(float(lat[-1]), 4),
            "total_samples": n_samples,
            "total_time_ms": round(elapsed * 1000, 2),
            "per_sample_ms": round(elapsed * 1000 / n_samples, 4),
            "throughput_per_sec": round(n_samples / elapsed, 0),
        }


def export_all_models(
    weights_dir: Path,
    onnx_dir: Path,
    models_config: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Export all trained models to ONNX format."""
    onnx_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, Any]] = []

    for cfg in models_config:
        model_name = cfg["name"]
        model_class = cfg["class"]
        model_kwargs = cfg.get("kwargs", {})
        input_dim = cfg["input_dim"]
        weights_path = weights_dir / f"{model_name}.pt"

        if not weights_path.exists():
            print(f"  [ONNX] Skipping {model_name} — no weights at {weights_path}")
            continue

        try:
            model = model_class(**model_kwargs)
            model.load_state_dict(torch.load(weights_path, weights_only=True))
            model.eval()

            onnx_path = export_to_onnx(
                model, (input_dim,), onnx_dir / f"{model_name}.onnx",
                model_name=model_name,
            )

            # Benchmark
            if HAS_ORT:
                engine = ONNXInferenceEngine(onnx_path)
                bench = engine.benchmark(n_samples=1000, input_dim=input_dim)
                results.append({
                    "model_name": model_name,
                    "onnx_path": str(onnx_path),
                    "benchmark": bench,
                    "status": "success",
                })
            else:
                results.append({
                    "model_name": model_name,
                    "onnx_path": str(onnx_path),
                    "status": "exported_no_benchmark",
                })
        except Exception as e:
            print(f"  [ONNX] Failed to export {model_name}: {e}")
            results.append({
                "model_name": model_name,
                "status": "failed",
                "error": str(e),
            })

    return results


# ── Benchmark CLI (2026-11-30, W2-A) ─────────────────────────────────────────
# Real CPU latency measurement over the vendored ONNX exports. Usage:
#   python serving/onnx_export.py benchmark \
#       --onnx-dir onnx_models --out serving/onnx_cpu_benchmark_results.json
# Records measured p50/p95 with date + hardware note — no fabricated numbers.

MODEL_INPUT_DIMS: dict[str, int] = {
    # Input widths from inference/api_server.py + continuous_training/pipeline.py
    # (fraud: 15 numeric + 3 binary + 4 categorical = 22).
    "fraud_detection": 22,
    "churn_prediction": 20,
    "claims_adjudication": 17,
    "credit_scoring": 21,
    "anomaly_detection": 8,
}


def benchmark_onnx_dir(
    onnx_dir: str | Path,
    models: list[str] | None = None,
    n_runs: int = 200,
    batch_size: int = 32,
) -> dict[str, Any]:
    """Benchmark every ONNX model in a directory on CPU and return results."""
    if not HAS_ORT:
        raise RuntimeError("onnxruntime not installed — cannot benchmark")

    import datetime
    import os
    import platform

    onnx_dir = Path(onnx_dir)
    processor = platform.processor()
    if not processor:
        # platform.processor() is often empty on Linux — use CPUID model name.
        try:
            with open("/proc/cpuinfo") as f:
                for line in f:
                    if line.startswith("model name"):
                        processor = line.split(":", 1)[1].strip()
                        break
        except OSError:
            pass
    results: dict[str, Any] = {
        "benchmark_date": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "hardware": {
            "processor": processor or "unknown",
            "machine": platform.machine(),
            "python_version": platform.python_version(),
            "cpu_count": os.cpu_count(),
            "onnxruntime_version": ort.__version__,
            "providers": ["CPUExecutionProvider"],
        },
        "config": {"n_runs": n_runs, "batch_size": batch_size},
        "models": {},
    }

    names = models or sorted(MODEL_INPUT_DIMS)
    for name in names:
        onnx_path = onnx_dir / f"{name}.onnx"
        if not onnx_path.exists():
            print(f"  [BENCH] Skipping {name} — no ONNX export at {onnx_path}")
            results["models"][name] = {"status": "skipped_no_onnx_export"}
            continue
        input_dim = MODEL_INPUT_DIMS.get(name)
        if input_dim is None:
            print(f"  [BENCH] Skipping {name} — unknown input dim")
            results["models"][name] = {"status": "skipped_unknown_input_dim"}
            continue
        engine = ONNXInferenceEngine(onnx_path)
        bench = engine.benchmark(
            input_dim=input_dim, n_runs=n_runs, batch_size=batch_size,
        )
        results["models"][name] = {"status": "ok", "input_dim": input_dim, **bench}
        print(
            f"  [BENCH] {name}: p50={bench['latency_p50_ms']}ms "
            f"p95={bench['latency_p95_ms']}ms (batch={batch_size}, runs={n_runs})"
        )

    return results


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="ONNX CPU benchmark harness")
    sub = parser.add_subparsers(dest="command", required=True)
    bench = sub.add_parser("benchmark", help="Benchmark vendored ONNX models on CPU")
    bench.add_argument("--onnx-dir", default="onnx_models")
    bench.add_argument("--out", default=None, help="Write results JSON here")
    bench.add_argument("--n-runs", type=int, default=200)
    bench.add_argument("--batch-size", type=int, default=32)
    bench.add_argument("--models", nargs="*", default=None)
    args = parser.parse_args()

    if args.command == "benchmark":
        report = benchmark_onnx_dir(
            args.onnx_dir, models=args.models,
            n_runs=args.n_runs, batch_size=args.batch_size,
        )
        payload = json.dumps(report, indent=2)
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(payload + "\n")
            print(f"  [BENCH] Results written to {out_path}")
        else:
            print(payload)
