"""A/B champion/challenger shadow-serving tests (2026-11-30, W2-E).

Real FastAPI TestClient legs against REAL torch models written to tmp
weights dirs (champion + challenger). No mocks: the champion response is
served by the real model; the challenger runs as a real background task
(TestClient awaits background tasks before returning, so assertions on the
shadow log are deterministic).
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("httpx", reason="FastAPI TestClient needs httpx")
from fastapi.testclient import TestClient  # noqa: E402

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from models.fraud_detection.model import FraudDetectionNet  # noqa: E402

FRAUD_REQ = {
    "policy_age_days": 400, "premium_ngn": 120000, "claim_amount_ngn": 900000,
    "claim_premium_ratio": 7.5, "claims_last_30d": 1, "claims_last_90d": 2,
    "claims_last_365d": 3, "doc_ocr_confidence": 0.91, "face_match_score": 0.88,
    "liveness_score": 0.93, "unique_devices_30d": 2, "unique_ips_30d": 2,
    "hour_of_submission": 14, "same_bank_claims_count": 1, "agent_fraud_rate": 0.05,
    "doc_verified": 1, "ip_country_match": 1, "is_weekend": 0,
    "doc_type_encoded": 1, "device_type_encoded": 0,
    "claim_type_encoded": 2, "product_encoded": 0,
}


def _write_weights(weights_dir: Path, name: str, seed: int, version: str) -> None:
    weights_dir.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(seed)
    model = FraudDetectionNet(n_numeric=15, n_binary=3, n_categorical_embed=4)
    torch.save(model.state_dict(), weights_dir / f"{name}.pt")
    (weights_dir / f"{name}_metadata.json").write_text(json.dumps({
        "version": version,
        "scaler_means": [0.0] * 22,
        "scaler_stds": [1.0] * 22,
    }))


@pytest.fixture()
def ab_env(tmp_path, monkeypatch):
    log_dir = tmp_path / "logs"
    monkeypatch.setenv("AI_ML_FEATURE_LOG_DIR", str(log_dir))
    monkeypatch.setenv("AI_ML_FEATURE_LOG", "false")  # isolate: feature log off
    return tmp_path, log_dir


def _client(tmp_path, monkeypatch, *, shadow: bool, challenger_seed: int | None = 99):
    weights = tmp_path / "weights"
    _write_weights(weights, "fraud_detection", seed=7, version="champ-v1")
    ch_dir = tmp_path / "challenger"
    if challenger_seed is not None:
        _write_weights(ch_dir, "fraud_detection", seed=challenger_seed, version="chal-v9")
    monkeypatch.setenv("AI_ML_AB_SHADOW_ENABLED", "true" if shadow else "false")
    monkeypatch.setenv("AI_ML_AB_CHALLENGER_DIR", str(ch_dir))
    from inference.api_server import create_app
    return TestClient(create_app(weights_dir=weights))


class TestShadowServing:
    def test_shadow_off_writes_nothing(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        with _client(tmp_path, monkeypatch, shadow=False) as client:
            r = client.post("/predict/fraud", json=FRAUD_REQ)
        assert r.status_code == 200
        assert not (log_dir / "fraud_detection_ab_shadow.jsonl").exists()

    def test_shadow_on_logs_both_scores_and_versions(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        with _client(tmp_path, monkeypatch, shadow=True) as client:
            r = client.post("/predict/fraud", json=FRAUD_REQ)
        assert r.status_code == 200
        rows = [json.loads(x) for x in
                (log_dir / "fraud_detection_ab_shadow.jsonl").read_text().splitlines()]
        assert len(rows) == 1
        row = rows[0]
        assert row["champion_version"] == "champ-v1"
        assert row["challenger_version"] == "chal-v9"
        assert 0.0 <= row["champion_score"] <= 1.0
        assert 0.0 <= row["challenger_score"] <= 1.0
        # The champion response is the logged champion score — no fabrication.
        assert abs(row["champion_score"] - r.json()["prediction"]) < 1e-6
        assert abs(row["abs_delta"] - abs(row["challenger_score"] - row["champion_score"])) < 1e-9

    def test_champion_response_unchanged_by_shadow(self, ab_env, monkeypatch):
        tmp_path, _ = ab_env
        with _client(tmp_path, monkeypatch, shadow=False) as c1:
            r1 = c1.post("/predict/fraud", json=FRAUD_REQ)
        with _client(tmp_path, monkeypatch, shadow=True) as c2:
            r2 = c2.post("/predict/fraud", json=FRAUD_REQ)
        # schema + scores identical; only the timing field may legitimately vary
        b1, b2 = r1.json(), r2.json()
        assert set(b1) == set(b2)
        for k in b1:
            if k != "inference_ms":
                assert b1[k] == b2[k], k

    def test_missing_challenger_never_breaks_champion(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        with _client(tmp_path, monkeypatch, shadow=True, challenger_seed=None) as client:
            r = client.post("/predict/fraud", json=FRAUD_REQ)
        assert r.status_code == 200  # champion answers despite no challenger
        rows = [json.loads(x) for x in
                (log_dir / "fraud_detection_ab_shadow.jsonl").read_text().splitlines()]
        # Honest row: null challenger score + error, NOT a fabricated score.
        assert rows[0]["challenger_score"] is None
        assert "error" in rows[0]

    def test_corrupt_challenger_never_breaks_champion(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        ch_dir = tmp_path / "challenger"
        ch_dir.mkdir(parents=True, exist_ok=True)
        (ch_dir / "fraud_detection.pt").write_bytes(b"not a checkpoint")
        with _client(tmp_path, monkeypatch, shadow=True, challenger_seed=None) as client:
            r = client.post("/predict/fraud", json=FRAUD_REQ)
        assert r.status_code == 200
        rows = [json.loads(x) for x in
                (log_dir / "fraud_detection_ab_shadow.jsonl").read_text().splitlines()]
        assert rows[0]["challenger_score"] is None and "error" in rows[0]


class TestComparisonAndPromotion:
    def _ct_client(self, tmp_path, monkeypatch):
        from continuous_training.api import create_continuous_training_app
        from continuous_training.pipeline import PipelineConfig
        cfg = PipelineConfig(
            data_dir=tmp_path / "d", ingestion_dir=tmp_path / "i",
            lakehouse_dir=tmp_path / "l", drift_reference_dir=tmp_path / "r",
            registry_dir=tmp_path / "reg", weights_dir=tmp_path / "w",
        )
        return TestClient(create_continuous_training_app(cfg))

    def _seed_shadow_log(self, log_dir: Path, n: int) -> None:
        log_dir.mkdir(parents=True, exist_ok=True)
        with open(log_dir / "fraud_detection_ab_shadow.jsonl", "w") as f:
            for i in range(n):
                champ = 0.3 + (i % 5) * 0.05
                chal = champ + (0.02 if i % 3 else 0.2)
                f.write(json.dumps({
                    "ts": 1.0, "model": "fraud_detection",
                    "champion_version": "champ-v1", "champion_score": champ,
                    "challenger_version": "chal-v9", "challenger_score": chal,
                    "abs_delta": abs(chal - champ),
                }) + "\n")

    def test_comparison_from_real_rows(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        self._seed_shadow_log(log_dir, 9)
        with self._ct_client(tmp_path, monkeypatch) as client:
            r = client.get("/ct/ab/comparison/fraud_detection")
        assert r.status_code == 200
        body = r.json()
        assert body["n_scored"] == 9
        # real math: deltas are 0.2 (i%3==0 → 3 rows) and 0.02 (6 rows)
        assert abs(body["mean_abs_delta"] - (3 * 0.2 + 6 * 0.02) / 9) < 1e-6
        assert abs(body["disagreement_rate"] - 3 / 9) < 1e-6  # 0.2 > 0.1 thr
        assert body["challenger_versions"] == ["chal-v9"]

    def test_comparison_fails_loud_without_log(self, ab_env, monkeypatch):
        tmp_path, _ = ab_env
        with self._ct_client(tmp_path, monkeypatch) as client:
            r = client.get("/ct/ab/comparison/fraud_detection")
        assert r.status_code == 409
        assert "shadow data unavailable" in r.json()["detail"]

    def test_promotion_refused_on_thin_data(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        self._seed_shadow_log(log_dir, 3)  # < min
        monkeypatch.setenv("AI_ML_AB_MIN_SHADOW_N", "10")
        with self._ct_client(tmp_path, monkeypatch) as client:
            r = client.post("/ct/ab/promote/fraud_detection")
        assert r.status_code == 409
        assert "insufficient real shadow data" in r.json()["detail"]

    def test_promotion_with_real_evidence(self, ab_env, monkeypatch):
        tmp_path, log_dir = ab_env
        self._seed_shadow_log(log_dir, 12)
        monkeypatch.setenv("AI_ML_AB_MIN_SHADOW_N", "10")
        ch_dir = tmp_path / "challenger"
        _write_weights(ch_dir, "fraud_detection", seed=99, version="chal-v9")
        monkeypatch.setenv("AI_ML_AB_CHALLENGER_DIR", str(ch_dir))
        target_dir = tmp_path / "promoted"
        monkeypatch.setenv("AI_ML_AB_PROMOTE_TARGET_DIR", str(target_dir))
        # pre-existing champion → must be backed up
        target_dir.mkdir(parents=True, exist_ok=True)
        (target_dir / "fraud_detection.pt").write_bytes(b"old-champion")

        with self._ct_client(tmp_path, monkeypatch) as client:
            r = client.post("/ct/ab/promote/fraud_detection")
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["status"] == "promoted"
        # champion backup preserved; challenger content now at target
        backups = list(target_dir.glob("fraud_detection.pt.champion-backup-*"))
        assert len(backups) == 1 and backups[0].read_bytes() == b"old-champion"
        assert (target_dir / "fraud_detection.pt").read_bytes() == (ch_dir / "fraud_detection.pt").read_bytes()
        # audit record exists and carries the real comparison
        rec = [json.loads(x) for x in
               (target_dir / "ab_promotions.jsonl").read_text().splitlines()]
        assert rec[0]["comparison"]["n_scored"] == 12
        assert "no hot-reload" in rec[0]["note"]
