"""Unit tests for the classical-forensics heuristic signals.

Uses synthetic numpy images (noise = camera-like, flat = screen/print-like)
so no fixtures, weights, or network are needed.
"""

import numpy as np
from app.services.image_features import (
    WEIGHTS,
    compute_heuristics,
    ensemble_probability,
    moire_score,
    texture_score,
)

RNG = np.random.default_rng(42)


def _noise_image(h=128, w=128):
    return RNG.integers(0, 256, size=(h, w, 3), dtype=np.uint8).astype(np.float64)


def _flat_image(h=128, w=128, value=200):
    return np.full((h, w, 3), value, dtype=np.float64)


def _gray(img):
    return np.mean(img, axis=2)


def test_weights_sum_to_one():
    assert abs(sum(WEIGHTS.values()) - 1.0) < 1e-9


def test_flat_image_more_suspicious_than_noisy_on_texture():
    noisy = texture_score(_gray(_noise_image()))
    flat = texture_score(_gray(_flat_image()))
    assert flat > noisy
    assert flat == 1.0


def test_moire_higher_for_periodic_lattice():
    # Synthetic "screen lattice": strong periodic grid superimposed.
    y, x = np.mgrid[0:128, 0:128]
    lattice = 128 + 60 * np.sin(2 * np.pi * x / 4) * np.sin(2 * np.pi * y / 4)
    noisy = _gray(_noise_image())
    assert moire_score(lattice) > moire_score(noisy)


def test_signals_within_unit_interval_on_random_inputs():
    for seed in range(5):
        img = np.random.default_rng(seed).integers(0, 256, (96, 96, 3)).astype(np.float64)
        signals = compute_heuristics(img)
        for name, value in signals.items():
            assert 0.0 <= value <= 1.0, f"{name} out of range"
        p = ensemble_probability(signals)
        assert 0.0 <= p <= 1.0


def test_flat_image_ensemble_suspicious():
    p = ensemble_probability(compute_heuristics(_flat_image()))
    assert p >= 0.5  # a featureless image must lean toward reject
