"""
W2-B retraining driver — fraud, churn, credit (ml-audit gap items 3 & 12).

Regenerates the synthetic datasets with the rewritten latent-propensity
generators, retrains the three affected PyTorch models on CPU with the same
architectures/hyperparameters as train_all.py, re-exports ONNX, and writes
honest measured metrics (seed + date + hardware + data sizes) to
results/training_results.json.

Unlike train_all.py this script also reports a HELD-OUT TEST AUC (the
third split from prepare_binary_classification_data, never used for model
selection) and a linear-probe AUC as separability evidence.

Run from ai-ml-platform/:
    python -m training.retrain_core_models
"""

from __future__ import annotations

import json
import platform
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import torch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from data_generation.synthetic_insurance_data import (
    generate_fraud_dataset,
    generate_churn_dataset,
    generate_credit_dataset,
)
from models.fraud_detection.model import FraudDetectionNet
from models.churn_prediction.model import ChurnPredictionNet
from models.credit_scoring.model import CreditScoringNet
from training.trainer import (
    prepare_binary_classification_data,
    train_binary_classifier,
)

DATA_DIR = ROOT / "data"
WEIGHTS_DIR = ROOT / "weights"
ONNX_DIR = ROOT / "onnx_models"
RESULTS_DIR = ROOT / "results"

SEED = 42
FRAUD_N = 50_000
CHURN_N = 40_000
CREDIT_N = 35_000
EPOCHS = 40


def _hardware_note() -> str:
    try:
        with open("/proc/cpuinfo") as f:
            model = next(l.split(":", 1)[1].strip() for l in f if l.startswith("model name"))
    except Exception:
        model = platform.processor() or "unknown"
    try:
        with open("/proc/meminfo") as f:
            mem_kb = int(f.readline().split()[1])
        mem_gb = round(mem_kb / 1024 / 1024, 1)
    except Exception:
        mem_gb = "unknown"
    return f"{model}, {torch.get_num_threads()} torch threads, {mem_gb}GB RAM, CPU-only"


def _test_auc(model, test_loader) -> float:
    from sklearn.metrics import roc_auc_score
    model.eval()
    probs, targets = [], []
    with torch.no_grad():
        for X_batch, y_batch in test_loader:
            out = model(X_batch)
            logit = out[1] if isinstance(out, tuple) else out
            probs.append(torch.sigmoid(logit).numpy())
            targets.append(y_batch.numpy())
    return float(roc_auc_score(np.concatenate(targets), np.concatenate(probs)))


def _linear_probe_auc(df: pd.DataFrame, feature_cols: list[str], target: str) -> float:
    """3-fold CV logistic-regression AUC — separability evidence."""
    from sklearn.linear_model import LogisticRegression
    from sklearn.model_selection import cross_val_predict
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    from sklearn.metrics import roc_auc_score
    X = df[feature_cols].to_numpy(np.float32)
    y = df[target].to_numpy()
    probe = make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000))
    p = cross_val_predict(probe, X, y, cv=3, method="predict_proba")[:, 1]
    return float(roc_auc_score(y, p))


def _export_onnx(name: str, model: torch.nn.Module, input_dim: int) -> str:
    try:
        from serving.onnx_export import export_to_onnx
        ONNX_DIR.mkdir(parents=True, exist_ok=True)
        export_to_onnx(model, (input_dim,), ONNX_DIR / f"{name}.onnx", model_name=name)
        return "exported"
    except Exception as e:  # honest record, not silent
        return f"failed: {e}"


def main() -> None:
    torch.manual_seed(SEED)
    np.random.seed(SEED)
    run_started = datetime.now(timezone.utc).isoformat()
    print("=" * 70)
    print("  W2-B retrain: fraud / churn / credit (CPU)")
    print(f"  torch={torch.__version__}  seed={SEED}  started={run_started}")
    print(f"  hardware: {_hardware_note()}")
    print("=" * 70)

    results: dict[str, dict] = {}
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    # ── 1. Regenerate datasets ──────────────────────────────────────────────
    print("\n[1/4] Generating datasets (latent-propensity generators)...")
    fraud_df = generate_fraud_dataset(FRAUD_N, seed=SEED)
    churn_df = generate_churn_dataset(CHURN_N, seed=SEED + 1)
    credit_df = generate_credit_dataset(CREDIT_N, seed=SEED + 3)
    fraud_df.to_parquet(DATA_DIR / "fraud_detection.parquet", index=False)
    churn_df.to_parquet(DATA_DIR / "churn_prediction.parquet", index=False)
    credit_df.to_parquet(DATA_DIR / "credit_scoring.parquet", index=False)
    print(f"  fraud: {len(fraud_df)} rows, rate={fraud_df['is_fraud'].mean():.4f}")
    print(f"  churn: {len(churn_df)} rows, rate={churn_df['churned'].mean():.4f}")
    print(f"  credit: {len(credit_df)} rows, default rate={credit_df['defaulted'].mean():.4f}")

    # ── 2. Fraud detection ──────────────────────────────────────────────────
    print("\n[2/4] Training FraudDetectionNet...")
    from sklearn.preprocessing import LabelEncoder
    fraud_feature_cols = [
        "policy_age_days", "premium_ngn", "claim_amount_ngn", "claim_premium_ratio",
        "claims_last_30d", "claims_last_90d", "claims_last_365d",
        "doc_ocr_confidence", "face_match_score", "liveness_score",
        "unique_devices_30d", "unique_ips_30d", "hour_of_submission",
        "same_bank_claims_count", "agent_fraud_rate",
        "doc_verified", "ip_country_match", "is_weekend",
    ]
    for col in ["doc_type", "device_type", "claim_type", "policy_product"]:
        le = LabelEncoder()
        fraud_df[col + "_enc"] = le.fit_transform(fraud_df[col])
        fraud_feature_cols.append(col + "_enc")

    train_loader, val_loader, test_loader, fraud_scaler, _ = prepare_binary_classification_data(
        fraud_df, fraud_feature_cols, "is_fraud", batch_size=512,
    )
    fraud_model = FraudDetectionNet(n_numeric=15, n_binary=3, n_categorical_embed=4,
                                    hidden_dim=128, n_residual_blocks=3)
    fraud_result = train_binary_classifier(
        fraud_model, train_loader, val_loader,
        n_epochs=EPOCHS, lr=1e-3, patience=8,
        model_name="fraud_detection", save_dir=WEIGHTS_DIR,
        use_focal_loss=True, focal_alpha=0.25, focal_gamma=2.0,
    )
    fraud_test_auc = _test_auc(fraud_model, test_loader)
    fraud_lr_auc = _linear_probe_auc(fraud_df.sample(12_000, random_state=0),
                                     fraud_feature_cols, "is_fraud")
    fraud_result.feature_names = fraud_feature_cols
    fraud_result.scaler_means = fraud_scaler.mean_.tolist()
    fraud_result.scaler_stds = fraud_scaler.scale_.tolist()
    fraud_result.save_metadata(WEIGHTS_DIR / "fraud_detection_metadata.json")
    fraud_onnx = _export_onnx("fraud_detection", fraud_model, 22)
    results["fraud_detection"] = {
        "test_auc": round(fraud_test_auc, 4),
        "best_val_auc": round(fraud_result.best_auc, 4),
        "best_f1": round(fraud_result.best_f1, 4),
        "best_epoch": fraud_result.best_epoch,
        "linear_probe_cv_auc": round(fraud_lr_auc, 4),
        "n_rows": len(fraud_df),
        "base_rate": round(float(fraud_df["is_fraud"].mean()), 4),
        "total_time_s": round(fraud_result.total_time_s, 2),
        "onnx": fraud_onnx,
    }
    print(f"  fraud_detection: test_auc={fraud_test_auc:.4f} "
          f"val_auc={fraud_result.best_auc:.4f} linear_probe={fraud_lr_auc:.4f}")

    # ── 3. Churn prediction ─────────────────────────────────────────────────
    print("\n[3/4] Training ChurnPredictionNet...")
    churn_feature_cols = ChurnPredictionNet.FEATURE_NAMES
    train_loader, val_loader, test_loader, churn_scaler, _ = prepare_binary_classification_data(
        churn_df, churn_feature_cols, "churned", batch_size=512,
    )
    churn_model = ChurnPredictionNet(n_features=20, hidden_dim=96)
    churn_result = train_binary_classifier(
        churn_model, train_loader, val_loader,
        n_epochs=EPOCHS, lr=1e-3, patience=8,
        model_name="churn_prediction", save_dir=WEIGHTS_DIR,
        use_focal_loss=True, focal_alpha=0.3, focal_gamma=2.0,
    )
    churn_test_auc = _test_auc(churn_model, test_loader)
    churn_lr_auc = _linear_probe_auc(churn_df.sample(12_000, random_state=0),
                                     churn_feature_cols, "churned")
    churn_result.feature_names = churn_feature_cols
    churn_result.scaler_means = churn_scaler.mean_.tolist()
    churn_result.scaler_stds = churn_scaler.scale_.tolist()
    churn_result.save_metadata(WEIGHTS_DIR / "churn_prediction_metadata.json")
    churn_onnx = _export_onnx("churn_prediction", churn_model, 20)
    results["churn_prediction"] = {
        "test_auc": round(churn_test_auc, 4),
        "best_val_auc": round(churn_result.best_auc, 4),
        "best_f1": round(churn_result.best_f1, 4),
        "best_epoch": churn_result.best_epoch,
        "linear_probe_cv_auc": round(churn_lr_auc, 4),
        "n_rows": len(churn_df),
        "base_rate": round(float(churn_df["churned"].mean()), 4),
        "total_time_s": round(churn_result.total_time_s, 2),
        "onnx": churn_onnx,
    }
    print(f"  churn_prediction: test_auc={churn_test_auc:.4f} "
          f"val_auc={churn_result.best_auc:.4f} linear_probe={churn_lr_auc:.4f}")

    # ── 4. Credit scoring ───────────────────────────────────────────────────
    print("\n[4/4] Training CreditScoringNet (wide & deep)...")
    credit_feature_cols = CreditScoringNet.FEATURE_NAMES
    train_loader, val_loader, test_loader, credit_scaler, _ = prepare_binary_classification_data(
        credit_df, credit_feature_cols, "defaulted", batch_size=512,
    )
    credit_model = CreditScoringNet(n_features=21, wide_dim=64, deep_dims=(128, 96, 64))

    # Custom training loop for the dual-output credit net (same recipe as
    # train_all.py: AdamW + OneCycleLR + BCE on the default head).
    from sklearn.metrics import roc_auc_score as _roc_auc
    device = torch.device("cpu")
    credit_model = credit_model.to(device)
    optimizer = torch.optim.AdamW(credit_model.parameters(), lr=1e-3, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.OneCycleLR(
        optimizer, max_lr=3e-3, epochs=EPOCHS, steps_per_epoch=len(train_loader), pct_start=0.2,
    )
    best_val_loss = float("inf")
    patience_counter = 0
    credit_history: list[dict] = []
    credit_start = time.time()
    auc = 0.0
    best_auc = 0.0
    best_epoch = 0
    epoch = 0
    for epoch in range(1, EPOCHS + 1):
        credit_model.train()
        train_losses = []
        for X_batch, y_batch in train_loader:
            optimizer.zero_grad()
            _, default_logit = credit_model(X_batch)
            loss = torch.nn.functional.binary_cross_entropy_with_logits(default_logit, y_batch)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(credit_model.parameters(), 1.0)
            optimizer.step()
            scheduler.step()
            train_losses.append(loss.item())

        credit_model.eval()
        val_losses, all_probs, all_targets = [], [], []
        with torch.no_grad():
            for X_batch, y_batch in val_loader:
                _, default_logit = credit_model(X_batch)
                val_losses.append(torch.nn.functional.binary_cross_entropy_with_logits(
                    default_logit, y_batch).item())
                all_probs.append(torch.sigmoid(default_logit).numpy())
                all_targets.append(y_batch.numpy())
        preds = np.concatenate(all_probs)
        targets = np.concatenate(all_targets)
        auc = float(_roc_auc(targets, preds)) if len(np.unique(targets)) > 1 else 0.0
        avg_val = float(np.mean(val_losses))
        credit_history.append({"epoch": epoch, "train_loss": round(float(np.mean(train_losses)), 6),
                               "val_loss": round(avg_val, 6), "auc_roc": round(auc, 6)})
        if epoch % 5 == 0 or epoch == 1:
            print(f"  [credit_scoring] Epoch {epoch:3d}/{EPOCHS} | "
                  f"train_loss={np.mean(train_losses):.4f} val_loss={avg_val:.4f} | AUC={auc:.4f}")
        if avg_val < best_val_loss:
            best_val_loss = avg_val
            best_epoch = epoch
            best_auc = auc
            patience_counter = 0
            torch.save(credit_model.state_dict(), WEIGHTS_DIR / "credit_scoring.pt")
        else:
            patience_counter += 1
            if patience_counter >= 8:
                print(f"  [credit_scoring] Early stopping at epoch {epoch}")
                break
    credit_model.load_state_dict(torch.load(WEIGHTS_DIR / "credit_scoring.pt", weights_only=True))
    credit_total_time = time.time() - credit_start

    class _CreditResult:  # minimal stand-in for TrainingResult fields used below
        pass
    credit_result = _CreditResult()
    credit_result.best_auc = best_auc
    credit_result.best_epoch = best_epoch
    credit_result.best_val_loss = best_val_loss
    credit_result.total_epochs = epoch
    credit_result.total_time_s = credit_total_time
    credit_result.history = credit_history

    credit_test_auc = _test_auc(credit_model, test_loader)
    credit_lr_auc = _linear_probe_auc(credit_df.sample(12_000, random_state=0),
                                      credit_feature_cols, "defaulted")
    credit_meta = {
        "model_name": "credit_scoring",
        "best_epoch": credit_result.best_epoch,
        "best_val_loss": credit_result.best_val_loss,
        "best_auc": round(credit_result.best_auc, 4),
        "test_auc": round(credit_test_auc, 4),
        "total_epochs": credit_result.total_epochs,
        "total_time_s": round(credit_result.total_time_s, 2),
        "feature_names": credit_feature_cols,
        "scaler_means": [round(m, 6) for m in credit_scaler.mean_.tolist()],
        "scaler_stds": [round(s, 6) for s in credit_scaler.scale_.tolist()],
        "history": credit_result.history,
    }
    with open(WEIGHTS_DIR / "credit_scoring_metadata.json", "w") as f:
        json.dump(credit_meta, f, indent=2)
    credit_onnx = _export_onnx("credit_scoring", credit_model, 21)
    results["credit_scoring"] = {
        "test_auc": round(credit_test_auc, 4),
        "best_val_auc": round(credit_result.best_auc, 4),
        "best_epoch": credit_result.best_epoch,
        "linear_probe_cv_auc": round(credit_lr_auc, 4),
        "n_rows": len(credit_df),
        "base_rate": round(float(credit_df["defaulted"].mean()), 4),
        "total_time_s": round(credit_result.total_time_s, 2),
        "onnx": credit_onnx,
    }
    print(f"  credit_scoring: test_auc={credit_test_auc:.4f} "
          f"val_auc={credit_result.best_auc:.4f} linear_probe={credit_lr_auc:.4f}")

    # ── 5. Honest results record ────────────────────────────────────────────
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    results_path = RESULTS_DIR / "training_results.json"
    prior = {}
    if results_path.exists():
        with open(results_path) as f:
            prior = json.load(f)

    w2b_record = {
        "run": "w2b_retrain_core_models",
        "date_utc": run_started,
        "seed": SEED,
        "torch_version": torch.__version__,
        "python_version": platform.python_version(),
        "device": "cpu",
        "hardware": _hardware_note(),
        "data": {
            "fraud_detection": {"rows": len(fraud_df), "seed": SEED,
                                 "fraud_rate": round(float(fraud_df["is_fraud"].mean()), 4)},
            "churn_prediction": {"rows": len(churn_df), "seed": SEED + 1,
                                  "churn_rate": round(float(churn_df["churned"].mean()), 4)},
            "credit_scoring": {"rows": len(credit_df), "seed": SEED + 3,
                                "default_rate": round(float(credit_df["defaulted"].mean()), 4)},
        },
        "models": results,
        "notes": [
            "AUC values are measured on the held-out TEST split (never used "
            "for model selection); best_val_auc kept for continuity with the "
            "old results format.",
            "linear_probe_cv_auc = 3-fold CV logistic regression AUC; values "
            "well below 0.98 evidence that labels are NOT linearly separable.",
            "claims_adjudication/anomaly_detection/gnn_fraud/mcmc_risk "
            "weights were NOT retrained in this run (generators unchanged); "
            "their entries below are carried over from the previous run.",
        ],
        "previous_run": prior,
    }
    merged = {
        "run": w2b_record["run"],
        "date_utc": w2b_record["date_utc"],
        "seed": SEED,
        "pytorch_version": torch.__version__,
        "device": "cpu",
        "hardware": w2b_record["hardware"],
        "models": {**(prior.get("models", {})), **results},
        "w2b_run": w2b_record,
        "weight_files": {
            f.name: round(f.stat().st_size / (1024 * 1024), 2)
            for f in sorted(WEIGHTS_DIR.glob("*.pt"))
        },
        "data_files": {
            f.name: round(f.stat().st_size / (1024 * 1024), 2)
            for f in sorted(DATA_DIR.glob("*.parquet"))
        },
    }
    with open(results_path, "w") as f:
        json.dump(merged, f, indent=2)
    print(f"\nResults written to {results_path}")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
