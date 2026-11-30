"""Detection orchestration and fail-closed adjudication.

2026-11-30 (W7-B): DECISION POLICY (fail-closed by construction)
- `is_real=true` requires ALL of: image decodes, face detector works AND finds
  a face, and combined deepfake probability <= REAL_MAX (0.35).
- probability >= FAKE_MIN (0.50)            → fake (reject).
- 0.35 < probability < 0.50 (uncertain band) → reject as "uncertain".
  Uncertainty ALWAYS resolves toward reject, never toward pass.
- Any pipeline error / missing signal       → reject with reason.
This mirrors the TS adapters' strict boolean adjudication
(kycClient.ts:348 `isReal: d.is_real === true`) — a missing/malformed
response is also treated as not-real on the client side.
"""

import base64
import binascii
import io
import time
from typing import Optional

import numpy as np
import structlog
from PIL import Image

from app.models.schemas import DeepfakeDetectRequest, DeepfakeDetectResponse
from app.services import face_detect, image_features, onnx_backend

logger = structlog.get_logger(__name__)

REAL_MAX = 0.35  # p(fake) at or below this (with a detected face) → authentic
FAKE_MIN = 0.50  # p(fake) at or above this → deepfake/spoof
# Between REAL_MAX and FAKE_MIN: uncertain → reject.

# When an operator-supplied ONNX model is active it carries 60% of the
# combined probability; the heuristic ensemble carries 40%.
ONNX_WEIGHT = 0.6


class ImageDecodeError(ValueError):
    pass


def decode_image(b64: str) -> np.ndarray:
    """Decode base64 (with or without data-URL prefix) to an RGB array."""
    try:
        payload = b64.split(",", 1)[1] if b64.startswith("data:") and "," in b64 else b64
        raw = base64.b64decode(payload, validate=True)
        img = Image.open(io.BytesIO(raw)).convert("RGB")
        arr = np.array(img)
        if arr.size == 0 or min(arr.shape[:2]) < 32:
            raise ImageDecodeError("image too small (min 32x32)")
        return arr
    except (binascii.Error, ImageDecodeError) as exc:
        raise ImageDecodeError(str(exc)) from exc
    except Exception as exc:
        raise ImageDecodeError(f"undecodable image: {exc}") from exc


def combine_probabilities(heuristic_p: float, onnx_p: Optional[float]) -> tuple[float, str]:
    """Combine heuristic + optional model probability; returns (p, backend)."""
    if onnx_p is None:
        return heuristic_p, "heuristic"
    combined = ONNX_WEIGHT * onnx_p + (1.0 - ONNX_WEIGHT) * heuristic_p
    return round(min(max(combined, 0.0), 1.0), 4), "onnx+heuristic"


def adjudicate(probability: float, face: dict) -> tuple[bool, str, float]:
    """Map (probability, face evidence) to (is_real, deepfake_type, confidence).

    Pure function — the unit-tested core of the service's fail-closed policy.
    """
    if not face.get("available", False):
        return False, "undetermined", 0.0
    if not face.get("face_found", False):
        return False, "undetermined", 0.0
    if probability >= FAKE_MIN:
        confidence = min((probability - FAKE_MIN) / (1.0 - FAKE_MIN) + 0.5, 1.0)
        return False, "heuristic_spoof", round(confidence, 4)
    if probability <= REAL_MAX:
        confidence = min((REAL_MAX - probability) / REAL_MAX + 0.5, 1.0)
        return True, "none", round(confidence, 4)
    # Uncertain band: fail-closed toward reject.
    confidence = round(0.5 - abs(probability - (REAL_MAX + FAKE_MIN) / 2), 4)
    return False, "uncertain", max(confidence, 0.0)


async def detect(request: DeepfakeDetectRequest) -> DeepfakeDetectResponse:
    start = time.monotonic()

    def _elapsed() -> float:
        return round((time.monotonic() - start) * 1000, 2)

    try:
        img = decode_image(request.image_base64)
    except ImageDecodeError as exc:
        # Fail-closed: an undecodable image is never "real".
        logger.warning("deepfake_decode_failed", error=str(exc), session_id=request.session_id)
        return DeepfakeDetectResponse(
            is_real=False,
            confidence=0.0,
            deepfake_probability=1.0,
            deepfake_type="error",
            analysis={"error": "image_decode_failed", "detail": str(exc)},
            session_id=request.session_id,
            backend="heuristic",
            processing_time_ms=_elapsed(),
        )

    face = face_detect.detect_face(img)
    signals = image_features.compute_heuristics(img)
    heuristic_p = image_features.ensemble_probability(signals)
    onnx_p = onnx_backend.predict_fake_probability(img)
    probability, backend = combine_probabilities(heuristic_p, onnx_p)

    is_real, deepfake_type, confidence = adjudicate(probability, face)
    if deepfake_type == "heuristic_spoof" and onnx_p is not None and onnx_p >= FAKE_MIN:
        deepfake_type = "onnx_flagged"

    analysis = {
        "face": face,
        "signals": signals,
        "heuristic_probability": heuristic_p,
        "onnx_probability": onnx_p,
        "thresholds": {"real_max": REAL_MAX, "fake_min": FAKE_MIN},
        "onnx_backend": onnx_backend.backend_status(),
        "policy": "fail-closed: uncertain/error/no-face always reject",
    }
    logger.info(
        "deepfake_adjudicated",
        session_id=request.session_id,
        is_real=is_real,
        probability=probability,
        deepfake_type=deepfake_type,
        backend=backend,
    )
    return DeepfakeDetectResponse(
        is_real=is_real,
        confidence=confidence,
        deepfake_probability=probability,
        deepfake_type=deepfake_type,
        analysis=analysis,
        session_id=request.session_id,
        backend=backend,
        processing_time_ms=_elapsed(),
    )
