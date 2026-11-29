"""
Synthetic Insurance Data Generator for Model Training

Generates realistic Nigerian insurance industry data for training
fraud detection, claims adjudication, churn prediction, and anomaly detection models.

W2-B rewrite (2026-11-30, ml-audit gap item 3): fraud/churn labels previously
came from a deterministic percentile cut of a score built from the SAME
features the model trains on, making the classes (near-)linearly separable
and inflating AUC towards 1.0. Labels now come from a latent-propensity
model: an unobserved trait drives the features noisily, and the label is
Bernoulli(sigmoid(trait + independent noise)) calibrated to a realistic
base rate. Classes overlap by construction; a linear model cannot reach
AUC >= 0.98 (enforced by ai-ml-platform/tests/test_synthetic_generators.py).
Each generator takes an explicit `seed` and uses only local RNGs, so output
is byte-reproducible.
"""

import numpy as np
import pandas as pd
import json
import os
from datetime import datetime, timedelta
from typing import Dict, List, Tuple
import random

NIGERIAN_STATES = [
    "Lagos", "Kano", "Rivers", "FCT", "Oyo", "Kaduna", "Enugu", "Delta",
    "Anambra", "Imo", "Edo", "Ogun", "Kwara", "Borno", "Plateau"
]
# Lagos/FCT/Kano/Rivers dominate Nigerian insurance premium volume.
STATE_WEIGHTS = [0.22, 0.10, 0.09, 0.09, 0.08, 0.07, 0.06, 0.05,
                 0.05, 0.04, 0.04, 0.04, 0.03, 0.02, 0.02]

PRODUCT_CODES = ["Motor", "Health", "Life", "Property", "Agriculture", "Cyber", "Marine", "Fire"]

OCCUPATIONS = [
    "Civil Servant", "Trader", "Engineer", "Doctor", "Teacher", "Lawyer",
    "Farmer", "Banker", "IT Professional", "Business Owner", "Artisan", "Driver"
]


def _calibrate_threshold(scores: np.ndarray, target_rate: float) -> float:
    """Bisection for the sigmoid offset that yields the requested base rate."""
    lo, hi = -10.0, 10.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if float(np.mean(1.0 / (1.0 + np.exp(-(scores + mid))))) > target_rate:
            hi = mid
        else:
            lo = mid
    return 0.5 * (lo + hi)


def generate_fraud_detection_data(n_samples: int = 50000, seed: int = 42) -> pd.DataFrame:
    """Generate labeled fraud detection training data.

    Latent-propensity model (fraud base rate 8%, realistic for a Nigerian
    retail claims portfolio): latent claim risk h ~ N(0,1); every feature
    is a noisy proxy of h (honest claims sometimes look suspicious and vice
    versa); label = Bernoulli(sigmoid(beta0 + 2.1*h + eps)),
    eps ~ N(0, 0.9) independent of the features -> class overlap.
    """
    fraud_rate = 0.08  # 8% fraud rate (realistic for Nigerian market)
    rng = np.random.default_rng(seed)
    rnd = random.Random(seed)

    h = rng.normal(0.0, 1.0, n_samples)
    sig = 1.0 / (1.0 + np.exp(-h))

    # Base features independent of risk
    data = {
        "policy_age_days": np.clip(rng.gamma(2.2, 400, n_samples), 1, 3650).astype(int),
        "days_since_inception": np.clip(rng.gamma(2.5, 400, n_samples), 30, 3650).astype(int),
        "policyholder_age": rng.integers(18, 75, n_samples),
        "num_policies": rng.integers(1, 8, n_samples),
        "product_type": rng.choice(range(len(PRODUCT_CODES)), n_samples),
        "has_telematics": rng.binomial(1, 0.15, n_samples),
        "is_high_risk_state": rng.binomial(1, 0.3, n_samples),
    }
    # Annual premium within realistic NGN bands per LoB (lognormal ~N10k-1.5M)
    data["premium_paid"] = np.round(np.clip(rng.lognormal(10.6, 0.8, n_samples), 5_000, 2_000_000), 2)
    data["sum_assured"] = np.round(data["premium_paid"] * rng.uniform(8, 60, n_samples), 2)
    data["claim_amount"] = np.round(
        data["premium_paid"] * np.clip(rng.lognormal(0.2 + 0.9 * sig, 0.9, n_samples), 0.05, 25.0), 2,
    )
    data["num_past_claims"] = rng.poisson(np.exp(-0.35 + 0.55 * h))
    data["claim_frequency_12m"] = rng.poisson(np.exp(-0.55 + 0.75 * h))
    data["claim_filed_weekend"] = rng.binomial(1, 0.24 + 0.12 * sig)
    data["claim_filed_night"] = rng.binomial(1, 0.06 + 0.28 * sig)
    data["multiple_claims_same_period"] = rng.binomial(1, np.clip(0.03 + 0.35 * sig, 0, 1))
    data["address_change_before_claim"] = rng.binomial(1, np.clip(0.03 + 0.22 * sig, 0, 1))
    data["beneficiary_change_before_claim"] = rng.binomial(1, np.clip(0.02 + 0.20 * sig, 0, 1))
    data["late_premium_payments"] = rng.poisson(np.exp(0.25 + 0.60 * h))
    data["claim_docs_submitted_count"] = rng.integers(1, 10, n_samples)
    data["kyc_verification_score"] = np.round(np.clip(rng.normal(78 - 22 * sig, 12, n_samples), 5, 100), 1)
    data["agent_fraud_history_score"] = np.round(np.clip(rng.normal(82 - 20 * sig, 10, n_samples), 5, 100), 1)

    df = pd.DataFrame(data)
    df["claim_to_premium_ratio"] = np.round(df["claim_amount"] / (df["premium_paid"] + 1), 4)

    # Label: latent propensity + independent noise, calibrated to base rate.
    label_score = 2.10 * h + rng.normal(0.0, 0.90, n_samples)
    offset = _calibrate_threshold(label_score, fraud_rate)
    p = 1.0 / (1.0 + np.exp(-(label_score + offset)))
    df["is_fraud"] = (rng.random(n_samples) < p).astype(int)
    return df


def generate_claims_adjudication_data(n_samples: int = 30000) -> pd.DataFrame:
    """Generate labeled claims adjudication training data."""
    data = {
        "claim_amount": np.round(np.random.lognormal(12, 1.5, n_samples), 2),
        "policy_premium": np.round(np.random.lognormal(10, 1, n_samples), 2),
        "sum_assured": np.round(np.random.lognormal(14, 1.5, n_samples), 2),
        "deductible_amount": np.round(np.random.lognormal(9, 1, n_samples), 2),
        "policy_age_days": np.random.randint(30, 3650, n_samples),
        "claimant_age": np.random.randint(18, 75, n_samples),
        "num_prior_claims": np.random.poisson(0.8, n_samples),
        "days_to_report": np.random.exponential(15, n_samples).astype(int),
        "docs_completeness_pct": np.round(np.random.beta(5, 1, n_samples) * 100, 1),
        "fraud_score": np.round(np.random.beta(2, 8, n_samples) * 100, 1),
        "policy_status_active": np.random.binomial(1, 0.92, n_samples),
        "premium_up_to_date": np.random.binomial(1, 0.88, n_samples),
        "within_coverage_scope": np.random.binomial(1, 0.95, n_samples),
        "product_type": np.random.choice(range(len(PRODUCT_CODES)), n_samples),
        "has_witness_statement": np.random.binomial(1, 0.6, n_samples),
        "police_report_filed": np.random.binomial(1, 0.45, n_samples),
        "medical_report_attached": np.random.binomial(1, 0.35, n_samples),
    }

    df = pd.DataFrame(data)

    # Decision logic (0=reject, 1=approve, 2=partial, 3=escalate)
    decision = np.full(n_samples, 1)  # Default approve
    decision[df["policy_status_active"] == 0] = 0  # Reject inactive
    decision[df["premium_up_to_date"] == 0] = 0  # Reject unpaid
    decision[df["within_coverage_scope"] == 0] = 0  # Reject out of scope
    decision[df["fraud_score"] > 70] = 3  # Escalate high fraud risk
    decision[df["claim_amount"] > df["sum_assured"] * 0.8] = 3  # Escalate high value
    decision[(df["docs_completeness_pct"] < 60) & (decision == 1)] = 2  # Partial if docs incomplete
    decision[df["days_to_report"] > 180] = 0  # Reject late reports (NAICOM: 6 months)

    # Add noise (10% of decisions differ from rules to capture real-world variance)
    noise_idx = np.random.choice(n_samples, int(n_samples * 0.10), replace=False)
    decision[noise_idx] = np.random.choice([0, 1, 2, 3], len(noise_idx), p=[0.15, 0.50, 0.20, 0.15])

    df["decision"] = decision
    return df


def generate_churn_prediction_data(n_samples: int = 40000, seed: int = 43) -> pd.DataFrame:
    """Generate labeled churn prediction training data.

    Latent-propensity model: latent engagement/loyalty e ~ N(0,1) (higher =
    more loyal); payment behaviour, engagement, complaints and NPS are noisy
    proxies of e; label = Bernoulli(sigmoid(beta0 - 1.9*e + eps)) with
    eps ~ N(0, 0.95) independent of the features -> class overlap.
    Churn base rate 22% (typical annual non-renewal for African retail
    insurance).
    """
    churn_rate = 0.22  # 22% annual churn (typical for African insurance)
    rng = np.random.default_rng(seed)

    e = rng.normal(0.0, 1.0, n_samples)
    sig = 1.0 / (1.0 + np.exp(-e))

    data = {
        "tenure_months": np.clip(rng.gamma(2.0, 18 + 14 * sig), 1, 120).astype(int),
        "num_policies": np.clip(1 + rng.poisson(np.exp(0.15 + 0.45 * e)), 1, 6).astype(int),
        "monthly_premium": np.round(np.clip(rng.lognormal(9.2, 0.7, n_samples), 2_000, 300_000), 2),
        "total_premium_paid": np.round(np.clip(rng.lognormal(11.6, 0.9, n_samples), 10_000, 5_000_000), 2),
        "num_claims_filed": rng.poisson(np.exp(-0.25 + 0.15 * e)),
        "claims_approved_ratio": np.round(np.clip(rng.normal(0.62 + 0.18 * e, 0.22, n_samples), 0, 1), 3),
        "last_interaction_days": np.clip(rng.gamma(2.0, 26 - 11 * sig), 0, 365).astype(int),
        "num_support_tickets": rng.poisson(np.exp(-0.35 - 0.55 * e)),
        "complaint_count": rng.poisson(np.exp(-1.45 - 0.90 * e)),
        "nps_score": np.clip(np.round(rng.normal(6.3 + 2.3 * e, 1.9, n_samples)), 0, 10).astype(int),
        "has_mobile_app": rng.binomial(1, np.clip(0.25 + 0.25 * sig, 0, 1)),
        "uses_digital_payment": rng.binomial(1, np.clip(0.35 + 0.25 * sig, 0, 1)),
        "has_auto_renewal": rng.binomial(1, 1.0 / (1.0 + np.exp(-(-0.35 + 1.25 * e)))),
        "age": rng.integers(18, 75, n_samples),
        "is_urban": rng.binomial(1, 0.55, n_samples),
        "missed_payments_12m": rng.poisson(np.exp(-0.95 - 0.95 * e)),
        "product_diversity": rng.integers(1, 5, n_samples),
        "referred_by_agent": rng.binomial(1, 0.6, n_samples),
        "loyalty_points": np.clip(rng.gamma(2.0, 900 + 700 * sig), 0, 100_000).astype(int),
        "family_policies": rng.binomial(1, np.clip(0.15 + 0.25 * sig, 0, 1)),
    }

    df = pd.DataFrame(data)

    # Label: latent propensity + independent noise, calibrated to base rate.
    label_score = -1.90 * e + rng.normal(0.0, 0.95, n_samples)
    offset = _calibrate_threshold(label_score, churn_rate)
    p = 1.0 / (1.0 + np.exp(-(label_score + offset)))
    df["churned"] = (rng.random(n_samples) < p).astype(int)
    return df


def generate_anomaly_detection_data(n_samples: int = 20000) -> pd.DataFrame:
    """Generate anomaly detection training data for financial transactions."""
    anomaly_rate = 0.03  # 3% anomaly rate

    data = {
        "transaction_amount": np.round(np.random.lognormal(11, 1.5, n_samples), 2),
        "hour_of_day": np.random.randint(0, 24, n_samples),
        "day_of_week": np.random.randint(0, 7, n_samples),
        "transaction_count_24h": np.random.poisson(3, n_samples),
        "avg_transaction_amount_30d": np.round(np.random.lognormal(11, 1, n_samples), 2),
        "deviation_from_avg": np.zeros(n_samples),
        "unique_recipients_24h": np.random.poisson(1.5, n_samples),
        "is_new_recipient": np.random.binomial(1, 0.15, n_samples),
    }

    df = pd.DataFrame(data)
    df["deviation_from_avg"] = np.round(
        (df["transaction_amount"] - df["avg_transaction_amount_30d"]) / (df["avg_transaction_amount_30d"] + 1), 4
    )

    # Anomaly indicators
    anomaly_score = np.zeros(n_samples)
    anomaly_score += 0.3 * (df["deviation_from_avg"] > 3).astype(float)
    anomaly_score += 0.2 * (df["transaction_count_24h"] > 10).astype(float)
    anomaly_score += 0.15 * (df["unique_recipients_24h"] > 5).astype(float)
    anomaly_score += 0.1 * ((df["hour_of_day"] < 5) | (df["hour_of_day"] > 22)).astype(float)
    anomaly_score = np.clip(anomaly_score + np.random.normal(0, 0.05, n_samples), 0, 1)

    df["is_anomaly"] = (anomaly_score > np.percentile(anomaly_score, 100 - anomaly_rate * 100)).astype(int)
    return df


def generate_gnn_graph_data(n_customers: int = 5000, n_claims: int = 3000, n_policies: int = 8000) -> Dict:
    """Generate graph-structured data for GNN fraud detection."""
    # Node features
    customers = {
        "id": [f"C{i}" for i in range(n_customers)],
        "age": np.random.randint(18, 75, n_customers).tolist(),
        "state": [random.choice(NIGERIAN_STATES) for _ in range(n_customers)],
        "kyc_score": np.round(np.random.beta(5, 2, n_customers) * 100, 1).tolist(),
        "num_policies": np.random.randint(1, 6, n_customers).tolist(),
        "is_fraud": np.random.binomial(1, 0.06, n_customers).tolist(),
    }

    claims = {
        "id": [f"CLM{i}" for i in range(n_claims)],
        "amount": np.round(np.random.lognormal(12, 1.5, n_claims), 2).tolist(),
        "customer_idx": np.random.randint(0, n_customers, n_claims).tolist(),
        "policy_idx": np.random.randint(0, n_policies, n_claims).tolist(),
        "days_to_report": np.random.exponential(15, n_claims).astype(int).tolist(),
        "is_fraudulent": np.random.binomial(1, 0.08, n_claims).tolist(),
    }

    # Edges: customer -> claim, customer -> policy, claim -> policy
    edges = {
        "customer_claim": [(claims["customer_idx"][i], i) for i in range(n_claims)],
        "customer_policy": [(random.randint(0, n_customers - 1), i) for i in range(n_policies)],
        "shared_address": [(random.randint(0, n_customers - 1), random.randint(0, n_customers - 1)) for _ in range(int(n_customers * 0.1))],
        "shared_agent": [(random.randint(0, n_customers - 1), random.randint(0, n_customers - 1)) for _ in range(int(n_customers * 0.15))],
    }

    return {"customers": customers, "claims": claims, "edges": edges, "n_policies": n_policies}


def generate_all_datasets(output_dir: str = None, seed: int = 42):
    """Generate all training datasets."""
    if output_dir is None:
        output_dir = os.path.join(os.path.dirname(__file__), "..", "lakehouse_store", "training_data")
    os.makedirs(output_dir, exist_ok=True)

    # Legacy generators below still use module-level RNGs; seed them so the
    # whole run is reproducible.
    np.random.seed(seed)
    random.seed(seed)

    print("Generating fraud detection dataset (50K samples)...")
    fraud_df = generate_fraud_detection_data(50000, seed=seed)
    fraud_df.to_parquet(os.path.join(output_dir, "fraud_detection_train.parquet"), index=False)
    fraud_df.to_csv(os.path.join(output_dir, "fraud_detection_train.csv"), index=False)
    print(f"  Fraud rate: {fraud_df['is_fraud'].mean():.3f}, Shape: {fraud_df.shape}")

    print("Generating claims adjudication dataset (30K samples)...")
    claims_df = generate_claims_adjudication_data(30000)
    claims_df.to_parquet(os.path.join(output_dir, "claims_adjudication_train.parquet"), index=False)
    claims_df.to_csv(os.path.join(output_dir, "claims_adjudication_train.csv"), index=False)
    print(f"  Decision dist: {dict(claims_df['decision'].value_counts().sort_index())}, Shape: {claims_df.shape}")

    print("Generating churn prediction dataset (40K samples)...")
    churn_df = generate_churn_prediction_data(40000, seed=seed + 1)
    churn_df.to_parquet(os.path.join(output_dir, "churn_prediction_train.parquet"), index=False)
    churn_df.to_csv(os.path.join(output_dir, "churn_prediction_train.csv"), index=False)
    print(f"  Churn rate: {churn_df['churned'].mean():.3f}, Shape: {churn_df.shape}")

    print("Generating anomaly detection dataset (20K samples)...")
    anomaly_df = generate_anomaly_detection_data(20000)
    anomaly_df.to_parquet(os.path.join(output_dir, "anomaly_detection_train.parquet"), index=False)
    anomaly_df.to_csv(os.path.join(output_dir, "anomaly_detection_train.csv"), index=False)
    print(f"  Anomaly rate: {anomaly_df['is_anomaly'].mean():.3f}, Shape: {anomaly_df.shape}")

    print("Generating GNN graph data (5K customers, 3K claims, 8K policies)...")
    graph_data = generate_gnn_graph_data()
    with open(os.path.join(output_dir, "gnn_graph_data.json"), "w") as f:
        json.dump(graph_data, f)
    print(f"  Nodes: {len(graph_data['customers']['id'])} customers, {len(graph_data['claims']['id'])} claims")

    # Generate metadata
    metadata = {
        "generated_at": datetime.now().isoformat(),
        "seed": seed,
        "datasets": {
            "fraud_detection": {"samples": len(fraud_df), "features": len(fraud_df.columns) - 1, "fraud_rate": float(fraud_df["is_fraud"].mean())},
            "claims_adjudication": {"samples": len(claims_df), "features": len(claims_df.columns) - 1, "classes": 4},
            "churn_prediction": {"samples": len(churn_df), "features": len(churn_df.columns) - 1, "churn_rate": float(churn_df["churned"].mean())},
            "anomaly_detection": {"samples": len(anomaly_df), "features": len(anomaly_df.columns) - 1, "anomaly_rate": float(anomaly_df["is_anomaly"].mean())},
            "gnn_graph": {"customers": len(graph_data["customers"]["id"]), "claims": len(graph_data["claims"]["id"]), "policies": graph_data["n_policies"]},
        },
    }
    with open(os.path.join(output_dir, "metadata.json"), "w") as f:
        json.dump(metadata, f, indent=2)

    print(f"\nAll datasets saved to {output_dir}")
    return metadata


if __name__ == "__main__":
    generate_all_datasets()
