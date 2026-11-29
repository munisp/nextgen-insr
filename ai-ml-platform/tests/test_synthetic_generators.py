"""Generator tests (W2-B, 2026-11-30 — ml-audit gap item 3).

Covers the rewritten latent-propensity generators in
data_generation/synthetic_insurance_data.py:
  * seed reproducibility (byte-identical frames for identical seeds);
  * base-rate calibration;
  * Nigerian-market distribution sanity (state mix, LoB premium bands, NGN);
  * class overlap: a LINEAR model must NOT reach AUC >= 0.98 on fraud/churn
    labels (the pre-fix generators were trivially separable, AUC 1.0);
  * learnable signal: a strong non-linear model must beat a coin flip
    comfortably (the pre-fix credit generator was noise, AUC 0.556);
  * fraud-ring structure (shared phone/address/payout-account patterns).
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import cross_val_predict
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import LabelEncoder, StandardScaler

from data_generation import synthetic_insurance_data as sid

FRAUD_FEATURES = [
    "policy_age_days", "premium_ngn", "claim_amount_ngn", "claim_premium_ratio",
    "claims_last_30d", "claims_last_90d", "claims_last_365d",
    "doc_ocr_confidence", "face_match_score", "liveness_score",
    "unique_devices_30d", "unique_ips_30d", "hour_of_submission",
    "same_bank_claims_count", "agent_fraud_rate",
    "doc_verified", "ip_country_match", "is_weekend",
]
CHURN_FEATURES = [
    "tenure_months", "n_policies", "total_premium_ngn", "n_claims_filed",
    "n_claims_approved", "claim_approval_rate", "late_payments_12m",
    "missed_payments_12m", "auto_renewal", "app_logins_30d",
    "support_calls_90d", "complaints_12m", "nps_score", "last_interaction_days",
    "has_motor", "has_health", "has_life", "has_property",
    "competitor_quote_requested", "premium_increase_pct",
]
CREDIT_FEATURES = [
    "monthly_airtime_ngn", "monthly_data_gb", "active_sim_months",
    "calls_per_day", "sms_per_day", "unique_contacts_30d",
    "recharge_frequency_30d", "data_consistency_score",
    "bank_account_age_months", "monthly_income_ngn", "monthly_expenses_ngn",
    "savings_ratio", "existing_loans", "loan_repayment_history",
    "debt_to_income", "bvn_verified", "nin_verified", "address_verified",
    "mobile_money_active", "mobile_money_txn_30d", "mobile_money_volume_30d",
]


def _encoded(df: pd.DataFrame, cols: list[str], cat_cols: list[str]) -> np.ndarray:
    X = df.copy()
    for c in cat_cols:
        X[c] = LabelEncoder().fit_transform(X[c])
    return X[cols].to_numpy(np.float32)


def _linear_cv_auc(X: np.ndarray, y: np.ndarray) -> float:
    probe = make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000))
    p = cross_val_predict(probe, X, y, cv=3, method="predict_proba")[:, 1]
    return float(roc_auc_score(y, p))


def _hgb_cv_auc(X: np.ndarray, y: np.ndarray) -> float:
    clf = HistGradientBoostingClassifier(max_iter=200, random_state=0)
    p = cross_val_predict(clf, X, y, cv=3, method="predict_proba")[:, 1]
    return float(roc_auc_score(y, p))


# ── Reproducibility ───────────────────────────────────────────────────────────

def test_fraud_generator_reproducible():
    a = sid.generate_fraud_dataset(2_000, seed=123)
    b = sid.generate_fraud_dataset(2_000, seed=123)
    pd.testing.assert_frame_equal(a, b)


def test_churn_generator_reproducible():
    a = sid.generate_churn_dataset(2_000, seed=123)
    b = sid.generate_churn_dataset(2_000, seed=123)
    pd.testing.assert_frame_equal(a, b)


def test_credit_generator_reproducible():
    a = sid.generate_credit_dataset(2_000, seed=123)
    b = sid.generate_credit_dataset(2_000, seed=123)
    pd.testing.assert_frame_equal(a, b)


def test_different_seeds_differ():
    a = sid.generate_fraud_dataset(2_000, seed=1)
    b = sid.generate_fraud_dataset(2_000, seed=2)
    assert not a.equals(b)


# ── Base-rate calibration ─────────────────────────────────────────────────────

def test_fraud_base_rate(fraud_df):
    assert 0.05 <= fraud_df["is_fraud"].mean() <= 0.11


def test_churn_base_rate(churn_df):
    assert 0.11 <= churn_df["churned"].mean() <= 0.19


def test_credit_default_base_rate(credit_df):
    """Nigerian insured retail-lending book: 8-15% 12-month default."""
    assert 0.08 <= credit_df["defaulted"].mean() <= 0.15


# ── Nigerian-market realism ───────────────────────────────────────────────────

def test_state_distribution_weighted(fraud_df):
    vc = fraud_df["state"].value_counts(normalize=True)
    assert vc.idxmax() == "Lagos"
    assert vc.head(4).sum() > 0.40  # Lagos+Abuja+Kano+Rivers dominate


def test_premium_bands_by_line_of_business(fraud_df):
    med = fraud_df.groupby("policy_product")["premium_ngn"].median()
    for product, (lo, hi, _sigma) in sid.PREMIUM_BANDS_NGN.items():
        assert lo <= med[product] <= hi, f"{product} median premium out of band"


def test_premiums_are_naira_scaled(fraud_df):
    assert fraud_df["premium_ngn"].min() >= 500        # microinsurance floor
    assert fraud_df["premium_ngn"].max() <= 15_000_000  # marine hull ceiling


def test_channel_mix_agent_dominated(fraud_df):
    shares = fraud_df["channel"].value_counts(normalize=True)
    assert shares.idxmax() == "agent"
    assert 0.35 <= shares["agent"] <= 0.70


def test_claim_month_seasonality(fraud_df):
    motor = fraud_df[fraud_df["policy_product"].str.startswith("motor")]
    dec_jan = motor["claim_month"].isin([12, 1]).mean()
    assert dec_jan > 0.20  # festive-season motor peak vs ~17% flat baseline


# ── Fraud rings ───────────────────────────────────────────────────────────────

def test_fraud_rings_share_identifiers(fraud_df):
    ring = fraud_df[fraud_df["fraud_ring_member"] == 1]
    assert len(ring) > 0
    # Ring members share phones/accounts far more often than the population.
    assert (ring["shared_phone_count"] > 0).mean() > 0.4
    assert (ring["same_bank_claims_count"] >= 2).mean() > 0.3


def test_fraud_rings_elevated_but_not_deterministic(fraud_df):
    ring_rate = fraud_df.loc[fraud_df["fraud_ring_member"] == 1, "is_fraud"].mean()
    base = fraud_df["is_fraud"].mean()
    assert ring_rate > 2.0 * base     # strong ring signal
    assert ring_rate < 0.95           # but membership != guilt (overlap)


# ── Class overlap / learnability ──────────────────────────────────────────────

def test_fraud_not_linearly_separable(fraud_df):
    X = _encoded(fraud_df, FRAUD_FEATURES + ["doc_type", "device_type"],
                 ["doc_type", "device_type"])
    auc = _linear_cv_auc(X, fraud_df["is_fraud"].to_numpy())
    assert auc < 0.98, f"fraud labels linearly separable (AUC={auc:.4f})"


def test_fraud_learnable_nonlinear(fraud_df):
    X = _encoded(fraud_df, FRAUD_FEATURES + ["doc_type", "device_type"],
                 ["doc_type", "device_type"])
    auc = _hgb_cv_auc(X, fraud_df["is_fraud"].to_numpy())
    assert 0.70 <= auc <= 0.97, f"fraud signal unrealistic (AUC={auc:.4f})"


def test_churn_not_linearly_separable(churn_df):
    X = churn_df[CHURN_FEATURES].to_numpy(np.float32)
    auc = _linear_cv_auc(X, churn_df["churned"].to_numpy())
    assert auc < 0.98, f"churn labels linearly separable (AUC={auc:.4f})"


def test_churn_learnable_nonlinear(churn_df):
    X = churn_df[CHURN_FEATURES].to_numpy(np.float32)
    auc = _hgb_cv_auc(X, churn_df["churned"].to_numpy())
    assert 0.68 <= auc <= 0.97, f"churn signal unrealistic (AUC={auc:.4f})"


def test_credit_not_a_coin_flip_and_not_perfect(credit_df):
    """The pre-fix generator gave AUC ~0.556 (noise). Must be learnable
    now, but bounded well below 1.0 (real credit data)."""
    X = credit_df[CREDIT_FEATURES].to_numpy(np.float32)
    auc = _hgb_cv_auc(X, credit_df["defaulted"].to_numpy())
    assert 0.62 <= auc <= 0.95, f"credit signal unrealistic (AUC={auc:.4f})"


def test_credit_not_linearly_separable(credit_df):
    X = credit_df[CREDIT_FEATURES].to_numpy(np.float32)
    auc = _linear_cv_auc(X, credit_df["defaulted"].to_numpy())
    assert auc < 0.98


# ── Credit feature economics ──────────────────────────────────────────────────

def test_credit_directional_sanity(credit_df):
    """Defaults must rise with debt burden and fall with repayment history."""
    hi_dti = credit_df[credit_df["debt_to_income"] > 0.5]["defaulted"].mean()
    lo_dti = credit_df[credit_df["debt_to_income"] < 0.15]["defaulted"].mean()
    assert hi_dti > lo_dti
    borrowers = credit_df[credit_df["existing_loans"] > 0]
    good = borrowers[borrowers["loan_repayment_history"] > 0.9]["defaulted"].mean()
    bad = borrowers[borrowers["loan_repayment_history"] < 0.6]["defaulted"].mean()
    assert bad > good


def test_credit_income_is_naira_segmented(credit_df):
    med = credit_df.groupby("income_segment")["monthly_income_ngn"].median()
    assert med["informal_low"] < med["informal_mid"] < med["salaried"] < med["high_income"]
    assert 20_000 <= med["salaried"] <= 1_500_000
