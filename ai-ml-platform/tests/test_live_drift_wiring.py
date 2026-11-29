"""Live drift wiring tests (2026-11-30, W2-C, ml-audit §11 item 8).

Covers the real data path: inference/api_server.py emits per-request feature
distributions (JSONL) → continuous_training.drift_detector.LiveDriftMonitor
consumes them against persisted training references → Prometheus metrics +
status file. Also covers the T-W2B-1 credit analysis metadata contract and
the /metrics exposition.

No mocks: real JSONL writes, real DriftDetector PSI/KS computation, real
FastAPI app with the repo's real committed weights.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from continuous_training.drift_detector import (  # noqa: E402
    DriftConfig,
    DriftDetector,
    LiveDriftConfig,
    LiveDriftMonitor,
)
from inference.api_server import (  # noqa: E402
    CreditAnalysisMetadata,
    FeatureDistributionLogger,
    create_app,
)


def _write_feature_log(path: Path, rows: list[dict[str, float]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        for feats in rows:
            f.write(json.dumps({"ts": 1.0, "features": feats}) + "\n")


class TestFeatureDistributionLogger:
    def test_writes_real_jsonl(self, tmp_path, monkeypatch):
        monkeypatch.setenv("AI_ML_FEATURE_LOG", "true")
        logger = FeatureDistributionLogger(tmp_path)
        logger.log("fraud_detection", ["a", "b"], np.array([1.5, 2.5], dtype=np.float32))
        logger.log("fraud_detection", ["a", "b"], np.array([3.5, 4.5], dtype=np.float32))
        lines = (tmp_path / "fraud_detection.jsonl").read_text().strip().split("\n")
        assert len(lines) == 2
        rec = json.loads(lines[0])
        assert rec["features"] == {"a": 1.5, "b": 2.5}
        assert "ts" in rec

    def test_disabled_env_suppresses_writes(self, tmp_path, monkeypatch):
        monkeypatch.setenv("AI_ML_FEATURE_LOG", "false")
        logger = FeatureDistributionLogger(tmp_path)
        logger.log("fraud_detection", ["a"], np.array([1.0], dtype=np.float32))
        assert not (tmp_path / "fraud_detection.jsonl").exists()


class TestLiveDriftMonitor:
    # PSI on density-normalized histograms is noisy at small n — the
    # reference/log windows below are sized (2000/1000 rows, 10 bins) so the
    # same-distribution case scores well under the 0.2 gate and the shifted
    # case scores well over it (measured 2026-11-30: ~0.01 vs ~9.5).
    _DRIFT_CFG = DriftConfig(min_samples=50, n_bins=10)

    def _make_reference(self, ref_dir: Path, feature: str, n: int = 2000) -> None:
        rng = np.random.RandomState(7)
        X = rng.normal(0.0, 1.0, size=(n, 1)).astype(np.float32)
        detector = DriftDetector(self._DRIFT_CFG)
        detector.set_reference(X, [feature])
        ref_dir.mkdir(parents=True, exist_ok=True)
        detector.save_reference(ref_dir / "fraud_detection_reference.json")

    def test_no_data_is_honest(self, tmp_path):
        monitor = LiveDriftMonitor(LiveDriftConfig(
            feature_log_dir=tmp_path / "logs",
            reference_dir=tmp_path / "refs",
            status_file=tmp_path / "logs" / "drift_status.json",
            prom_file=tmp_path / "logs" / "ai_ml_drift.prom",
        ))
        status = monitor.compute_live_drift(["fraud_detection"])
        assert status["fraud_detection"]["status"] == "no_data"

    def test_stable_traffic_scores_low_drift(self, tmp_path):
        self._make_reference(tmp_path / "refs", "claim_amount_ngn")
        rng = np.random.RandomState(11)
        rows = [{"claim_amount_ngn": float(v)} for v in rng.normal(0, 1, 1000)]
        _write_feature_log(tmp_path / "logs" / "fraud_detection.jsonl", rows)
        monitor = LiveDriftMonitor(LiveDriftConfig(
            feature_log_dir=tmp_path / "logs",
            reference_dir=tmp_path / "refs",
            status_file=tmp_path / "logs" / "drift_status.json",
            prom_file=tmp_path / "logs" / "ai_ml_drift.prom",
        ), self._DRIFT_CFG)
        status = monitor.compute_live_drift()
        entry = status["fraud_detection"]
        assert entry["status"] == "computed"
        assert entry["n_requests"] == 1000
        assert entry["overall_drift_score"] < 0.2
        assert entry["should_retrain"] is False
        # Status file + prom file written with the same real values.
        on_disk = json.loads((tmp_path / "logs" / "drift_status.json").read_text())
        assert on_disk["fraud_detection"]["overall_drift_score"] == entry["overall_drift_score"]
        prom = (tmp_path / "logs" / "ai_ml_drift.prom").read_text()
        assert f'ai_ml_drift_overall_score{{model="fraud_detection"}} {entry["overall_drift_score"]}' in prom
        assert 'ai_ml_drift_should_retrain{model="fraud_detection"} 0' in prom

    def test_shifted_traffic_flags_drift(self, tmp_path):
        self._make_reference(tmp_path / "refs", "claim_amount_ngn")
        rows = [{"claim_amount_ngn": float(v)} for v in np.linspace(50, 60, 1000)]
        _write_feature_log(tmp_path / "logs" / "fraud_detection.jsonl", rows)
        monitor = LiveDriftMonitor(LiveDriftConfig(
            feature_log_dir=tmp_path / "logs",
            reference_dir=tmp_path / "refs",
            status_file=tmp_path / "logs" / "drift_status.json",
            prom_file=tmp_path / "logs" / "ai_ml_drift.prom",
        ), self._DRIFT_CFG)
        status = monitor.compute_live_drift()
        entry = status["fraud_detection"]
        assert entry["status"] == "computed"
        assert entry["overall_drift_score"] > 0.2
        assert entry["should_retrain"] is True
        prom = (tmp_path / "logs" / "ai_ml_drift.prom").read_text()
        assert 'ai_ml_drift_should_retrain{model="fraud_detection"} 1' in prom

    def test_torn_tail_line_tolerated(self, tmp_path):
        self._make_reference(tmp_path / "refs", "claim_amount_ngn")
        rng = np.random.RandomState(3)
        log = tmp_path / "logs" / "fraud_detection.jsonl"
        _write_feature_log(log, [{"claim_amount_ngn": float(v)} for v in rng.normal(0, 1, 500)])
        with open(log, "a") as f:
            f.write('{"ts": 2.0, "features": {"claim_amount_ng')  # torn write
        monitor = LiveDriftMonitor(LiveDriftConfig(
            feature_log_dir=tmp_path / "logs",
            reference_dir=tmp_path / "refs",
            status_file=tmp_path / "logs" / "drift_status.json",
            prom_file=tmp_path / "logs" / "ai_ml_drift.prom",
        ), self._DRIFT_CFG)
        status = monitor.compute_live_drift()
        assert status["fraud_detection"]["status"] == "computed"


class TestApiServerMetricsAndCreditMetadata:
    @pytest.fixture(scope="class")
    def client(self, tmp_path_factory):
        # Real app, real committed weights; feature logs to a temp dir.
        # (class-scoped fixture ⇒ manual MonkeyPatch context)
        with pytest.MonkeyPatch.context() as m:
            m.setenv("AI_ML_FEATURE_LOG_DIR", str(tmp_path_factory.mktemp("featlogs")))
            from fastapi.testclient import TestClient

            app = create_app(weights_dir=PLATFORM_ROOT / "weights")
            with TestClient(app) as client:
                yield client

    def test_metrics_endpoint_exposes_real_gauges(self, client):
        resp = client.get("/metrics")
        assert resp.status_code == 200
        body = resp.text
        assert "ai_ml_model_loaded" in body
        # The repo's real committed weights load — the gauge must be 1.
        assert 'ai_ml_model_loaded{model="credit_scoring"} 1' in body

    def test_credit_analysis_metadata_echoed_verbatim(self, client):
        payload = {
            "monthly_airtime_ngn": 5000, "monthly_data_gb": 12,
            "active_sim_months": 36, "calls_per_day": 8, "sms_per_day": 15,
            "unique_contacts_30d": 45, "recharge_frequency_30d": 20,
            "data_consistency_score": 0.9, "bank_account_age_months": 48,
            "monthly_income_ngn": 350000, "monthly_expenses_ngn": 220000,
            "savings_ratio": 0.37, "existing_loans": 1,
            "loan_repayment_history": 0.95, "debt_to_income": 0.2,
            "bvn_verified": 1, "nin_verified": 1, "address_verified": 1,
            "mobile_money_active": 1, "mobile_money_txn_30d": 25,
            "mobile_money_volume_30d": 180000,
            "analysis": {
                "oldest_account_age_months": 96,
                "repayment_history_months": 24,
                "missed_payments_24m": 1,
                "bureau_score": 712,
                "bureau_band": "B",
                "income_segment": "formal_employed",
            },
        }
        resp = client.post("/predict/credit", json=payload)
        assert resp.status_code == 200
        data = resp.json()
        # T-W2B-1: analysis metadata echoed verbatim as ADDITIONAL metadata…
        assert data["analysis"] == payload["analysis"]
        # …and the contract note states the 21-feature model contract is
        # unchanged.
        assert "21-feature" in data["contract_version"]
        assert "unchanged" in data["contract_version"]
        # Model output fields unaffected.
        assert isinstance(data["credit_score"], float)
        assert data["model_name"] == "credit_scoring_net_v1"

    def test_credit_analysis_absent_is_null_not_synthesized(self, client):
        payload = {
            "monthly_airtime_ngn": 5000, "monthly_data_gb": 12,
            "active_sim_months": 36, "calls_per_day": 8, "sms_per_day": 15,
            "unique_contacts_30d": 45, "recharge_frequency_30d": 20,
            "data_consistency_score": 0.9, "bank_account_age_months": 48,
            "monthly_income_ngn": 350000, "monthly_expenses_ngn": 220000,
            "savings_ratio": 0.37, "existing_loans": 1,
            "loan_repayment_history": 0.95, "debt_to_income": 0.2,
            "bvn_verified": 1, "nin_verified": 1, "address_verified": 1,
            "mobile_money_active": 1, "mobile_money_txn_30d": 25,
            "mobile_money_volume_30d": 180000,
        }
        resp = client.post("/predict/credit", json=payload)
        assert resp.status_code == 200
        assert resp.json()["analysis"] is None

    def test_prediction_request_logged_for_drift(self, client):
        import os
        log_dir = Path(os.environ["AI_ML_FEATURE_LOG_DIR"])
        payload = {
            "amount_ngn": 150000, "hour": 14, "day_of_week": 3,
            "avg_txn_amount_30d": 120000, "txn_count_24h": 2, "txn_count_1h": 1,
            "days_since_last_txn": 5, "amount_deviation": 0.25,
        }
        resp = client.post("/predict/anomaly", json=payload)
        assert resp.status_code == 200
        log = log_dir / "anomaly_detection.jsonl"
        assert log.exists()
        rec = json.loads(log.read_text().strip().split("\n")[-1])
        assert rec["features"]["amount_ngn"] == 150000
        # /metrics now counts the real request.
        body = client.get("/metrics").text
        assert 'ai_ml_inference_requests_total{model="anomaly_detection"}' in body


class TestCreditAnalysisMetadataModel:
    def test_fields(self):
        meta = CreditAnalysisMetadata(
            oldest_account_age_months=96, repayment_history_months=24,
            missed_payments_24m=1, bureau_score=712, bureau_band="B",
            income_segment="formal_employed",
        )
        assert meta.bureau_score == 712
        assert meta.bureau_band == "B"
