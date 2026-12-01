# 2026-12-01 (W7-C, T-W7B-OBS1): /liveness/challenge/complete must ECHO the
# server-side challenge_type so server/routers/kyc.ts submitLivenessFrame can
# compare it against the stored livenessMethod (mismatch → fail closed).
# Service-level test (no deepface import — same boundary as
# test_challenge_evaluation.py).

from app.services.liveness_challenge import (
    complete_challenge,
    create_challenge_session,
)


def test_complete_echoes_challenge_type_head_turn():
    create_challenge_session("obs1-head", "head_turn")
    result = complete_challenge("obs1-head")
    assert result is not None
    assert result["challenge_type"] == "head_turn"
    # evaluation keys still present (no shape regression)
    assert "passed" in result


def test_complete_echoes_challenge_type_smile():
    create_challenge_session("obs1-smile", "smile")
    result = complete_challenge("obs1-smile")
    assert result is not None
    assert result["challenge_type"] == "smile"


def test_complete_unknown_session_still_none():
    assert complete_challenge("obs1-no-such-session") is None
