"""
DELETED 2026-11-30 (W2-A, ml-audit §6 / §11 gap item 2).

The MLflowModelRegistry / InsuranceModelRegistry implementation that lived
here has been removed and superseded by the MLflow-backed registry in
`ai-ml-platform/continuous_training/model_registry.py`, which is the single
canonical registry client for the platform (MLflow tracking server =
compose/k8s service `mlflow`, Postgres backend store).

Why deleted rather than wired in:
  1. This directory (`ray-integration`) is not an importable Python package
     (hyphenated name, no __init__.py), so ai-ml-platform could only use it
     via sys.path hacks — an integration built on import trickery.
  2. It duplicated the registry contract with an incompatible stage model
     (MLflow Staging/Production/Archived vs. the platform's
     champion/challenger/staging/archived semantics in continuous_training).
  3. Its __main__ demo "trained" a RandomForest on random labels and
     registered fabricated metrics (auc=0.92) — fabricated numbers are
     banned on this branch by standing policy.
  4. Nothing imported it (audit §6: "standalone, imports mlflow, unwired").

Migration path for any external consumer: use
`ai-ml-platform/continuous_training/model_registry.py` (ModelRegistry with
MLFLOW_TRACKING_URI set) — it preserves champion/challenger promotion and
keeps the legacy JSON catalog as a read-only fallback.
"""
