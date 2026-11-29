# Ray — deployment status (2026-11-30, W2-D)

## What IS deployed / real

- **Canonical implementation**: `ray_distributed/distributed_trainer.py`
  (Ray Train `TorchTrainer`). The legacy `training/ray_distributed_training.py`
  (Ray Tune/ASHA CLI) is **deprecated** — dated pointer in its header; no
  production caller.
- **CT pipeline routing**: `continuous_training/pipeline.py` —
  `_retrain_binary_ray()`. When `CT_RAY_ENABLED=true`, binary retraining
  (`fraud_detection`, `churn_prediction`) runs through the canonical Ray
  backend on the SAME prepared train/val batches the standard trainer uses.
  - `RAY_ADDRESS` set → connects to that real cluster (`ray://ray-head:10001`
    in compose/k8s).
  - `RAY_ADDRESS` unset → starts a real single-node local cluster.
  - Ray missing/failing → **loud fallback** to the standard local trainer,
    recorded in `run.errors` (never silently faked as distributed).
  - The distributed run yields a real best-epoch weight artifact
    (`result.best_checkpoints` → `<model>_ray_best.pt` → `weights/<model>.pt`)
    and an honest metrics dict (`auc` only — F1 is not computed in the
    distributed loop).
- **Single-node Ray head service**: `ray-head` in `docker-compose.yml`,
  `docker-compose.production.yml` and `k8s/base/services/ai-ml-platform.yaml`
  (image `rayproject/ray:2.9.3-cpu`, `ray start --head`; compose default
  `CT_RAY_ENABLED: "false"` — opt-in).
- **Tests**: `ai-ml-platform/tests/test_ray_distributed_backend.py` runs on a
  REAL local single-node Ray cluster (`ray.init(local_mode=False)`, real
  workers) — no fabricated "distributed" claims. Verified with ray 2.60.1
  (pip) in the W2-D sandbox; the compose/k8s image pins 2.9.3, matching the
  module docstring.

## What is NOT deployed (honest descope)

- **Multi-node Ray cluster** — only a single-node head is deployed; no
  worker nodes, no autoscaling. Enabling it later: add worker services
  pointed at the head's GCS port (6379) and raise `CT_RAY_WORKERS`.
- **Ray Serve** — no Ray Serve deployment exists; inference is served by
  `inference/api_server.py` (FastAPI, torch.load), unchanged.
- **KEDA Ray Serve external scaler** (`keda-ray-serve-scaler/`) — its
  scale target (a Ray Serve deployment) does not exist, so the scaler has
  no live target. See the status note in its README.
- **GNN/graph-model training via Ray** — not wired (graph is an analysis
  sidecar; see fraud_graph/graph_sync.py).

## Env reference

| Var | Default | Effect |
| --- | --- | --- |
| `CT_RAY_ENABLED` | `false` | Route binary CT retraining through Ray |
| `RAY_ADDRESS` | unset | Cluster address (`ray://host:10001`); unset = local cluster |
| `CT_RAY_WORKERS` | `2` | TorchTrainer workers for distributed runs |
