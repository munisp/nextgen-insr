"""Engine-level tests for the multi-frame challenge session model
(liveness_challenge.ChallengeSession).

2026-11-30 (W7-B fix1, verifier B2): these prove which challenge types can
actually PASS with the evidence the engine exposes, so the kyc.ts multi-frame
patch (W7-B report §4) only offers types proven here. Pure in-memory tests —
no Redis, no TensorFlow.
"""

from app.services.liveness_challenge import ChallengeSession


def _session(challenge_type: str) -> ChallengeSession:
    return ChallengeSession("test-session", challenge_type)


class TestHeadTurn:
    def test_passes_with_yaw_range(self):
        # Yaw proxy: face-center x movement across frames (what the W7-B
        # kyc.ts snippet derives from /liveness/detect facial_area).
        s = _session("head_turn")
        for yaw in (-8.0, 0.0, 8.0, 12.0):
            s.add_frame({"yaw": yaw})
        result = s.evaluate()
        assert result["passed"] is True
        assert result["yaw_range"] > 10.0

    def test_insufficient_frames_fails_closed(self):
        s = _session("head_turn")
        s.add_frame({"yaw": 5.0})
        assert s.evaluate()["passed"] is False

    def test_static_frames_fail(self):
        s = _session("head_turn")
        for _ in range(5):
            s.add_frame({"yaw": 1.0})
        assert s.evaluate()["passed"] is False

    def test_missing_yaw_frames_fail_closed(self):
        # The verifier's B2 scenario: frames with NO yaw key must not pass.
        s = _session("head_turn")
        for _ in range(5):
            s.add_frame({"dominant_emotion": "neutral"})
        assert s.evaluate()["passed"] is False

    def test_null_and_nonnumeric_yaw_fail_closed_not_crash(self):
        # 2026-11-30 (W7-B fix2, verifier N5): explicit yaw:null / string yaw
        # must not raise TypeError — they are dropped and the evaluation
        # fails closed on insufficient frames.
        s = _session("head_turn")
        for yaw in (None, None, "5", None):
            s.add_frame({"yaw": yaw})
        result = s.evaluate()
        assert result["passed"] is False
        assert result["reason"] == "insufficient_frames"

    def test_null_yaws_mixed_with_real_ones_use_only_real(self):
        s = _session("head_turn")
        for yaw in (None, -8.0, 0.0, None, 9.0):
            s.add_frame({"yaw": yaw})
        result = s.evaluate()
        assert result["passed"] is True
        assert result["yaw_range"] > 10.0


class TestSmile:
    def test_passes_with_neutral_to_happy_transition(self):
        s = _session("smile")
        for emotion in ("neutral", "neutral", "happy", "happy"):
            s.add_frame({"dominant_emotion": emotion})
        assert s.evaluate()["passed"] is True

    def test_all_happy_no_transition_fails(self):
        s = _session("smile")
        for _ in range(4):
            s.add_frame({"dominant_emotion": "happy"})
        assert s.evaluate()["passed"] is False

    def test_no_emotion_evidence_fails_closed(self):
        # The verifier's B2 scenario: emotion never populated must not pass.
        s = _session("smile")
        for _ in range(4):
            s.add_frame({"yaw": 3.0})
        assert s.evaluate()["passed"] is False


class TestBlink:
    def test_passes_with_ear_dip(self):
        s = _session("blink")
        for ear in (0.30, 0.28, 0.15, 0.29):
            s.add_frame({"ear": ear})
        assert s.evaluate()["passed"] is True

    def test_no_ear_evidence_fails_closed(self):
        # blink CANNOT pass without EAR frames — the engine exposes no EAR
        # source today, which is why the W7-B §4 patch excludes "blink".
        s = _session("blink")
        for _ in range(5):
            s.add_frame({"yaw": 2.0, "dominant_emotion": "neutral"})
        result = s.evaluate()
        assert result["passed"] is False
        assert result["reason"] == "insufficient_frames"


class TestPassive:
    def test_passive_always_passes(self):
        s = _session("passive")
        assert s.evaluate()["passed"] is True
