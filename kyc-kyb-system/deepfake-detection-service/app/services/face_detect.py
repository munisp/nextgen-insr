"""Face presence detection via OpenCV's bundled Haar cascade.

2026-11-30 (W7-B): HONEST NOTES — this uses the frontal-face Haar cascade
that SHIPS with opencv-python (a real, published detector — Viola/Jones),
not a fabricated model. It is weak compared to modern detectors and is used
only as a *presence gate*: a face must be found before any "real" verdict can
be issued. No face found → the service cannot verify authenticity →
fail-closed (is_real=false).
"""

import os

import cv2
import numpy as np
import structlog

logger = structlog.get_logger(__name__)

_cascade = None


def _get_cascade():
    global _cascade
    if _cascade is None:
        path = os.path.join(cv2.data.haarcascades, "haarcascade_frontalface_default.xml")
        _cascade = cv2.CascadeClassifier(path)
        if _cascade.empty():
            logger.error("haar_cascade_load_failed", path=path)
    return _cascade


def detect_face(img: np.ndarray) -> dict:
    """Detect face presence. Returns {"available": bool, "face_found": bool,
    "face_count": int, "largest_face": [x,y,w,h] | None}.

    "available" distinguishes a broken detector (fail-closed reason) from a
    legitimate no-face finding.
    """
    try:
        cascade = _get_cascade()
        if cascade is None or cascade.empty():
            return {"available": False, "face_found": False, "face_count": 0, "largest_face": None}
        gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY) if img.ndim == 3 else img
        faces = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(40, 40))
        if len(faces) == 0:
            return {"available": True, "face_found": False, "face_count": 0, "largest_face": None}
        largest = max(faces, key=lambda f: int(f[2]) * int(f[3]))
        return {
            "available": True,
            "face_found": True,
            "face_count": int(len(faces)),
            "largest_face": [int(v) for v in largest],
        }
    except Exception as exc:  # detector failure must never pass silently
        logger.error("face_detection_failed", error=str(exc))
        return {"available": False, "face_found": False, "face_count": 0, "largest_face": None}
