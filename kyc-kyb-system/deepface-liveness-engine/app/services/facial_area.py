"""Pure facial-area extraction helper (no DeepFace import — unit-testable).

2026-11-30 (W7-B fix1, verifier B2): factored out of deepface_service so the
bbox mapping used by /api/v1/liveness/detect is testable without TensorFlow.
"""


def facial_area_of(faces: list) -> dict | None:
    """Extract the primary face bounding box {x, y, w, h} from DeepFace
    extract_faces output. Returns None when no usable bbox is present."""
    if not faces:
        return None
    area = faces[0].get("facial_area")
    if not isinstance(area, dict):
        return None
    try:
        return {k: int(area[k]) for k in ("x", "y", "w", "h")}
    except (KeyError, TypeError, ValueError):
        return None
