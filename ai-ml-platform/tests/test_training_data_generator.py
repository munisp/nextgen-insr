"""Tests for training/synthetic_data_generator.py (W2-B, 2026-11-30).

The lakehouse training-data generator previously produced labels via a
deterministic percentile cut of a score built from the model's own
features (near-separable). These tests pin the rewritten latent-propensity
behaviour: reproducible, calibrated base rates, class overlap.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import cross_val_predict
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from training import synthetic_data_generator as sdg


def _linear_cv_auc(X: np.ndarray, y: np.ndarray) -> float:
    probe = make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000))
    p = cross_val_predict(probe, X, y, cv=3, method="predict_proba")[:, 1]
    return float(roc_auc_score(y, p))


def test_fraud_reproducible_and_calibrated():
    a = sdg.generate_fraud_detection_data(4_000, seed=7)
    b = sdg.generate_fraud_detection_data(4_000, seed=7)
    pd.testing.assert_frame_equal(a, b)
    assert 0.05 <= a["is_fraud"].mean() <= 0.11


def test_churn_reproducible_and_calibrated():
    a = sdg.generate_churn_prediction_data(4_000, seed=7)
    b = sdg.generate_churn_prediction_data(4_000, seed=7)
    pd.testing.assert_frame_equal(a, b)
    assert 0.17 <= a["churned"].mean() <= 0.27  # 22% target


def test_fraud_labels_not_linearly_separable():
    df = sdg.generate_fraud_detection_data(8_000, seed=11)
    X = df.drop(columns=["is_fraud"]).to_numpy(np.float32)
    auc = _linear_cv_auc(X, df["is_fraud"].to_numpy())
    assert auc < 0.98, f"training-data fraud labels separable (AUC={auc:.4f})"
    assert auc > 0.60, f"training-data fraud labels carry no signal (AUC={auc:.4f})"


def test_churn_labels_not_linearly_separable():
    df = sdg.generate_churn_prediction_data(8_000, seed=11)
    X = df.drop(columns=["churned"]).to_numpy(np.float32)
    auc = _linear_cv_auc(X, df["churned"].to_numpy())
    assert auc < 0.98, f"training-data churn labels separable (AUC={auc:.4f})"
    assert auc > 0.60, f"training-data churn labels carry no signal (AUC={auc:.4f})"
