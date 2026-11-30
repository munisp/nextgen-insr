"""Environment guards — fail loudly in CI if a dependency drift breaks a
production code path (e.g. opencv 5.x removing CascadeClassifier).

2026-11-30 (W7-B fix1): added after opencv-python-headless 5.1.0 was observed
to remove cv2.CascadeClassifier, silently disabling the face-presence gate.
"""


def test_opencv_has_cascade_classifier():
    import cv2

    assert hasattr(cv2, "CascadeClassifier"), (
        f"opencv {cv2.__version__} removed CascadeClassifier — face_detect.py "
        "requires opencv<5 (pinned in pyproject.toml)"
    )


def test_haar_cascade_loads():
    from app.services.face_detect import _get_cascade

    cascade = _get_cascade()
    assert cascade is not None and not cascade.empty(), (
        "haarcascade_frontalface_default.xml failed to load — face-presence "
        "gate would reject every image (fail-closed but dead)"
    )
