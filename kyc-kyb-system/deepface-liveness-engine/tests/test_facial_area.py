"""Tests for the facial_area bbox mapping exposed by /api/v1/liveness/detect.

2026-11-30 (W7-B fix1, verifier B2).
"""

from app.services.facial_area import facial_area_of


def test_extracts_int_bbox():
    faces = [{"facial_area": {"x": 10.9, "y": 20.2, "w": 100.5, "h": 120.0}, "confidence": 0.99}]
    assert facial_area_of(faces) == {"x": 10, "y": 20, "w": 100, "h": 120}


def test_empty_faces_returns_none():
    assert facial_area_of([]) is None


def test_missing_facial_area_returns_none():
    assert facial_area_of([{"confidence": 0.9}]) is None


def test_malformed_area_returns_none():
    assert facial_area_of([{"facial_area": "not-a-dict"}]) is None
    assert facial_area_of([{"facial_area": {"x": 1, "y": 2}}]) is None
    assert facial_area_of([{"facial_area": {"x": "a", "y": "b", "w": "c", "h": "d"}}]) is None
