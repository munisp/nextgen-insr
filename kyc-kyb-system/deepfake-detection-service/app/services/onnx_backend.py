"""Optional learned-model backend (ONNX Runtime).

2026-11-30 (W7-B): HARD HONESTY RULES
- This repository ships NO model weights. Zero. A model file is only used
  when an operator sets DEEPFAKE_ONNX_MODEL_PATH to a real file AND records
  its provenance (name, source URL, license, intended use) in deployment
  documentation — suggested candidates are MiniFASNet-class anti-spoofing
  ONNX exports or equivalent openly licensed face anti-spoofing models.
- If the model is missing/unloadable/malformed, the service logs the reason
  and runs heuristic-only. It never fabricates a model score.
- The model's output is interpreted as P(deepfake/spoof) in [0, 1] ONLY if
  the operator sets DEEPFAKE_ONNX_OUTPUT_IS_FAKE_PROB=true after verifying
  the model's semantics; otherwise the backend refuses to adjudicate and the
  heuristic ensemble alone decides (fail-closed design).
"""

import os
from typing import Optional

import numpy as np
import structlog

logger = structlog.get_logger(__name__)

_session = None
_input_name: Optional[str] = None
_load_error: Optional[str] = None


def _try_load() -> bool:
    global _session, _input_name, _load_error
    if _session is not None or _load_error is not None:
        return _session is not None
    model_path = os.environ.get("DEEPFAKE_ONNX_MODEL_PATH", "")
    if not model_path:
        _load_error = "DEEPFAKE_ONNX_MODEL_PATH not set"
        return False
    if not os.path.isfile(model_path):
        _load_error = f"model file not found: {model_path}"
        logger.warning("onnx_model_missing", path=model_path)
        return False
    if os.environ.get("DEEPFAKE_ONNX_OUTPUT_IS_FAKE_PROB", "").lower() != "true":
        _load_error = "output semantics not confirmed (DEEPFAKE_ONNX_OUTPUT_IS_FAKE_PROB != true)"
        logger.warning("onnx_output_semantics_unconfirmed")
        return False
    try:
        import onnxruntime as ort

        _session = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
        _input_name = _session.get_inputs()[0].name
        logger.info("onnx_model_loaded", path=model_path)
        return True
    except Exception as exc:
        _load_error = str(exc)
        logger.error("onnx_model_load_failed", error=str(exc))
        return False


def backend_status() -> dict:
    loaded = _try_load()
    return {
        "onnx_model_loaded": loaded,
        "load_error": None if loaded else _load_error,
    }


def predict_fake_probability(face_img: np.ndarray) -> Optional[float]:
    """Run the operator-supplied ONNX model. Returns P(fake) in [0,1] or
    None when no verified model is available (never a fabricated value)."""
    if not _try_load() or _session is None or _input_name is None:
        return None
    try:
        inp = _session.get_inputs()[0]
        shape = [d if isinstance(d, int) and d > 0 else 1 for d in inp.shape]
        # NCHW or NHWC resize to the model's expected spatial dims.
        if len(shape) == 4 and shape[1] in (1, 3):  # NCHW
            h, w = shape[2], shape[3]
            x = np.stack([face_img[:, :, c] for c in range(3)]) if face_img.ndim == 3 else face_img
            x = _resize_chw(x, h, w)[None].astype(np.float32) / 255.0
        else:  # NHWC
            h, w = shape[1], shape[2]
            x = _resize_hwc(face_img, h, w)[None].astype(np.float32) / 255.0
        out = _session.run(None, {_input_name: x})[0]
        p = float(np.asarray(out).reshape(-1)[0])
        # Squash logits to a probability if needed.
        if not (0.0 <= p <= 1.0):
            p = float(1.0 / (1.0 + np.exp(-p)))
        return round(min(max(p, 0.0), 1.0), 4)
    except Exception as exc:
        logger.error("onnx_inference_failed", error=str(exc))
        return None


def _resize_hwc(img: np.ndarray, h: int, w: int) -> np.ndarray:
    from PIL import Image

    return np.array(Image.fromarray(img.astype(np.uint8)).resize((w, h)))


def _resize_chw(x: np.ndarray, h: int, w: int) -> np.ndarray:
    from PIL import Image

    if x.ndim == 2:
        resized = Image.fromarray(x.astype(np.uint8)).resize((w, h))
        return np.stack([np.array(resized)] * 3)
    channels = [np.array(Image.fromarray(x[c].astype(np.uint8)).resize((w, h))) for c in range(x.shape[0])]
    return np.stack(channels)
