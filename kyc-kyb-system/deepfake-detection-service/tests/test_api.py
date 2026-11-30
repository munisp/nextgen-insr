"""API contract tests — the exact shape the TS adapters consume
(kycClient.ts:336-355: is_real, confidence, deepfake_probability,
deepfake_type, analysis) plus fail-closed behavior on bad input.
"""

import base64
import io

import numpy as np
from app.main import app
from fastapi.testclient import TestClient
from PIL import Image

client = TestClient(app)


def _b64_png(arr: np.ndarray) -> str:
    buf = io.BytesIO()
    Image.fromarray(arr.astype(np.uint8)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


def _noise_image(h=160, w=160) -> str:
    rng = np.random.default_rng(7)
    return _b64_png(rng.integers(0, 256, size=(h, w, 3), dtype=np.uint8))


def test_health_contract():
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "healthy"
    assert body["onnx_model_loaded"] is False  # no weights shipped
    assert body["backend"] == "heuristic"
    assert "capability_statement" in body


def test_detect_returns_adapter_contract_fields():
    res = client.post("/deepfake/detect", json={"image_base64": _noise_image()})
    assert res.status_code == 200
    body = res.json()
    for key in ("is_real", "confidence", "deepfake_probability", "deepfake_type", "analysis"):
        assert key in body
    assert isinstance(body["is_real"], bool)
    assert 0.0 <= body["confidence"] <= 1.0
    assert 0.0 <= body["deepfake_probability"] <= 1.0
    # Random noise contains no face → fail-closed reject.
    assert body["is_real"] is False
    assert body["deepfake_type"] == "undetermined"


def test_detect_rejects_garbage_base64_fail_closed():
    res = client.post("/deepfake/detect", json={"image_base64": "!!!not-base64!!!"})
    assert res.status_code == 200  # adapter reads the body; must not 500
    body = res.json()
    assert body["is_real"] is False
    assert body["deepfake_type"] == "error"
    assert body["deepfake_probability"] == 1.0


def test_detect_rejects_non_image_bytes_fail_closed():
    payload = base64.b64encode(b"this is not an image at all").decode()
    res = client.post("/deepfake/detect", json={"image_base64": payload})
    body = res.json()
    assert body["is_real"] is False
    assert body["deepfake_type"] == "error"


def test_detect_accepts_data_url_prefix():
    res = client.post(
        "/deepfake/detect",
        json={"image_base64": "data:image/png;base64," + _noise_image()},
    )
    assert res.status_code == 200
    assert res.json()["deepfake_type"] != "error"


def test_flat_image_no_face_rejects():
    flat = np.full((160, 160, 3), 210, dtype=np.uint8)
    res = client.post("/deepfake/detect", json={"image_base64": _b64_png(flat)})
    body = res.json()
    assert body["is_real"] is False
