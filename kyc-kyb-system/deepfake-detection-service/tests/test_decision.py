"""Unit tests for the fail-closed adjudication policy (detector.adjudicate).

2026-11-30 (W7-B): these tests pin the SECURITY-CRITICAL invariant — the
service may only say is_real=true for a confidently authentic image with a
detected face. Every other path must reject.
"""

from app.services.detector import FAKE_MIN, REAL_MAX, adjudicate, combine_probabilities

FACE_OK = {"available": True, "face_found": True, "face_count": 1}
FACE_NONE = {"available": True, "face_found": False, "face_count": 0}
FACE_BROKEN = {"available": False, "face_found": False, "face_count": 0}


class TestAdjudicateFailClosed:
    def test_confident_authentic_with_face_passes(self):
        is_real, dtype, conf = adjudicate(0.05, FACE_OK)
        assert is_real is True
        assert dtype == "none"
        assert 0.5 <= conf <= 1.0

    def test_boundary_real_max_passes(self):
        is_real, dtype, _ = adjudicate(REAL_MAX, FACE_OK)
        assert is_real is True
        assert dtype == "none"

    def test_just_above_real_max_rejects_as_uncertain(self):
        is_real, dtype, _ = adjudicate(REAL_MAX + 0.01, FACE_OK)
        assert is_real is False
        assert dtype == "uncertain"

    def test_just_below_fake_min_rejects_as_uncertain(self):
        is_real, dtype, _ = adjudicate(FAKE_MIN - 0.01, FACE_OK)
        assert is_real is False
        assert dtype == "uncertain"

    def test_fake_min_rejects_as_spoof(self):
        is_real, dtype, conf = adjudicate(FAKE_MIN, FACE_OK)
        assert is_real is False
        assert dtype == "heuristic_spoof"
        assert conf >= 0.5

    def test_high_probability_rejects_as_spoof(self):
        is_real, dtype, _ = adjudicate(0.95, FACE_OK)
        assert is_real is False
        assert dtype == "heuristic_spoof"

    def test_no_face_rejects_even_with_zero_probability(self):
        """A perfect heuristic score must NOT pass without a face — an empty
        or non-face image cannot be an authentic selfie."""
        is_real, dtype, conf = adjudicate(0.0, FACE_NONE)
        assert is_real is False
        assert dtype == "undetermined"
        assert conf == 0.0

    def test_broken_detector_rejects_even_with_zero_probability(self):
        is_real, dtype, conf = adjudicate(0.0, FACE_BROKEN)
        assert is_real is False
        assert dtype == "undetermined"
        assert conf == 0.0

    def test_uncertain_band_never_passes(self):
        for p in (0.36, 0.40, 0.42, 0.45, 0.49):
            is_real, dtype, _ = adjudicate(p, FACE_OK)
            assert is_real is False, f"p={p} must reject"
            assert dtype == "uncertain"


class TestCombineProbabilities:
    def test_heuristic_only_when_no_model(self):
        p, backend = combine_probabilities(0.30, None)
        assert p == 0.30
        assert backend == "heuristic"

    def test_model_weighted_blend(self):
        p, backend = combine_probabilities(0.0, 1.0)
        assert backend == "onnx+heuristic"
        assert abs(p - 0.6) < 1e-6  # ONNX_WEIGHT=0.6

    def test_blend_clamped_to_unit_interval(self):
        p, _ = combine_probabilities(1.0, 1.0)
        assert 0.0 <= p <= 1.0
