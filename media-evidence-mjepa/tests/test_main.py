"""Tests for media-evidence-mjepa (W50). No fakes on release-evidence paths:
scoring tests use REAL numpy math against hand-computed cosine values;
encoder-unavailable behavior is verified as an honest 503, never mocked."""
import math

from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_health_degraded_without_checkpoint():
    # Env has no EMBEDDING_CHECKPOINT in test → degraded is the honest state.
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "degraded"
    assert body["checkpoint_configured"] is False


def test_embed_audio_fails_closed_503():
    r = client.post("/embed/audio", json={"audio_b64": "AAAA"})
    assert r.status_code == 503


def test_score_duplicate_real_cosine():
    # Hand-computed: cosine([1,0],[1,0]) = 1.0, cosine([1,0],[0,1]) = 0.0,
    # cosine([1,0],[0.6,0.8]) = 0.6.
    r = client.post(
        "/score/duplicate",
        json={
            "query": [1.0, 0.0],
            "candidates": [[1.0, 0.0], [0.0, 1.0], [0.6, 0.8]],
            "top_k": 3,
        },
    )
    assert r.status_code == 200
    hits = r.json()["hits"]
    assert hits[0]["index"] == 0 and math.isclose(hits[0]["similarity"], 1.0, abs_tol=1e-6)
    assert hits[1]["index"] == 2 and math.isclose(hits[1]["similarity"], 0.6, abs_tol=1e-6)
    assert hits[2]["index"] == 1 and math.isclose(hits[2]["similarity"], 0.0, abs_tol=1e-6)


def test_score_duplicate_dim_mismatch_400():
    r = client.post(
        "/score/duplicate",
        json={"query": [1.0, 0.0], "candidates": [[1.0]], "top_k": 1},
    )
    assert r.status_code == 400


def test_consistency_real_cosine():
    r = client.post(
        "/score/consistency",
        json={"audio": [1.0, 0.0], "video": [0.6, 0.8]},
    )
    assert r.status_code == 200
    assert math.isclose(r.json()["similarity"], 0.6, abs_tol=1e-6)


def test_consistency_zero_norm_400():
    r = client.post(
        "/score/consistency",
        json={"audio": [0.0, 0.0], "video": [1.0, 0.0]},
    )
    assert r.status_code == 400
