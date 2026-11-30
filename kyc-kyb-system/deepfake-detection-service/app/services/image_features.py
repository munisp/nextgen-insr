"""Classical image-forensics heuristics for spoof/deepfake indication.

2026-11-30 (W7-B): HONEST IMPLEMENTATION NOTES
- These are hand-crafted statistical signals (extended from the platform's
  existing livenessSecurityEnhancements.ts:232-292 approach into a proper
  service). They detect *recapture/presentation artifacts* (screens, prints,
  recompression) and some synthesis artifacts (over-smoothing, abnormal
  spectra). They are NOT a trained deepfake classifier and carry NO measured
  accuracy claim. Thresholds are conservative engineering choices, not
  benchmark-calibrated values.
- Every function maps to "spoof indication" in [0, 1] where 1 = strongly
  suspicious. The ensemble in detector.py is deliberately fail-closed.
"""

import numpy as np

# Ensemble weights (sum = 1.0). Texture and frequency carry the most signal
# for recapture detection; the others are supporting signals.
WEIGHTS: dict[str, float] = {
    "moire": 0.25,
    "texture": 0.20,
    "frequency": 0.15,
    "color": 0.15,
    "edge": 0.10,
    "jpeg_grid": 0.15,
}


def _gray(img: np.ndarray) -> np.ndarray:
    return np.mean(img, axis=2).astype(np.float64) if img.ndim == 3 else img.astype(np.float64)


def moire_score(gray: np.ndarray) -> float:
    """Detect screen-recapture moiré: periodic peaks in the FFT spectrum.

    A photo OF a screen contains the screen's pixel lattice, which appears as
    isolated high-magnitude peaks at regular frequency offsets.
    """
    mag = np.abs(np.fft.fftshift(np.fft.fft2(gray)))
    h, w = mag.shape
    cy, cx = h // 2, w // 2
    # Exclude the DC/low-frequency core.
    y, x = np.ogrid[:h, :w]
    core = (y - cy) ** 2 + (x - cx) ** 2 <= (min(h, w) // 16) ** 2
    ring = mag.copy().astype(np.float64)
    ring[core] = 0.0
    mean_e = float(np.mean(ring)) + 1e-10
    peak_ratio = float(np.max(ring)) / mean_e
    # Empirically, natural images keep this ratio in the low hundreds; strong
    # lattice peaks push it far higher. Squash conservatively.
    return float(min(max((peak_ratio - 200.0) / 800.0, 0.0), 1.0))


def texture_score(gray: np.ndarray) -> float:
    """Under-textured faces are suspicious (screen/print flattening, or
    generative over-smoothing). Score = suspicion."""
    dx = np.diff(gray, axis=1)
    dy = np.diff(gray, axis=0)
    tex_var = float(np.var(dx) + np.var(dy))
    # Real camera photos of skin have substantial micro-texture variance.
    # Below ~200 (on 0-255 scale images) suspicion rises.
    return float(min(max((200.0 - tex_var) / 200.0, 0.0), 1.0)) if tex_var < 200.0 else 0.0


def frequency_score(gray: np.ndarray) -> float:
    """High-frequency energy deficit → suspicion (screens/prints/GAN smoothing
    all attenuate fine detail)."""
    mag = np.abs(np.fft.fftshift(np.fft.fft2(gray)))
    h, w = mag.shape
    cy, cx = h // 2, w // 2
    y, x = np.ogrid[:h, :w]
    r2 = (y - cy) ** 2 + (x - cx) ** 2
    inner = r2 <= (min(h, w) // 8) ** 2
    total = float(np.mean(mag)) + 1e-10
    hf_ratio = float(np.mean(mag[~inner])) / total
    # hf_ratio < 1 means less energy outside the core than average.
    return float(min(max((0.9 - hf_ratio) / 0.9, 0.0), 1.0))


def color_score(img: np.ndarray) -> float:
    """Narrow/quantized color distribution → suspicion (screen capture shows
    reduced color gamut and banding)."""
    if img.ndim != 3:
        return 0.5  # grayscale input: no color evidence — mid suspicion
    stds = [float(np.std(img[:, :, c])) for c in range(3)]
    mean_std = float(np.mean(stds))
    # Natural face photos typically show per-channel std well above ~25.
    return float(min(max((25.0 - mean_std) / 25.0, 0.0), 1.0)) if mean_std < 25.0 else 0.0


def edge_score(gray: np.ndarray) -> float:
    """Abnormal edge density — too few edges (smoothing) is suspicious."""
    ex = np.abs(np.diff(gray, axis=1))
    density = float(np.mean(ex > 25))
    return float(min(max((0.02 - density) / 0.02, 0.0), 1.0)) if density < 0.02 else 0.0


def jpeg_grid_score(gray: np.ndarray) -> float:
    """Double-JPEG-compression / recompression grid artifacts: energy
    concentrated at 8-pixel block boundaries in the spectrum."""
    spec = np.abs(np.fft.fft2(gray))
    h, w = spec.shape
    grid = spec[8::8, 8::8]
    if grid.size == 0:
        return 0.0
    ratio = float(np.max(grid)) / (float(np.mean(spec)) + 1e-10)
    return float(min(max((ratio - 50.0) / 200.0, 0.0), 1.0))


def compute_heuristics(img: np.ndarray) -> dict[str, float]:
    """Run all heuristic signals; returns per-signal suspicion scores."""
    g = _gray(img)
    return {
        "moire": round(moire_score(g), 4),
        "texture": round(texture_score(g), 4),
        "frequency": round(frequency_score(g), 4),
        "color": round(color_score(img), 4),
        "edge": round(edge_score(g), 4),
        "jpeg_grid": round(jpeg_grid_score(g), 4),
    }


def ensemble_probability(signals: dict[str, float]) -> float:
    """Weighted suspicion ensemble → deepfake probability in [0, 1]."""
    p = sum(WEIGHTS[k] * signals.get(k, 0.5) for k in WEIGHTS)
    return round(min(max(p, 0.0), 1.0), 4)
