# deepfake-detection-service

Deepfake / face-spoof detection signal behind the **existing** platform
adapter contract (`DEEPFAKE_SERVICE_URL`, port `8106`). Created 2026-11-30
(W7-B) — the adapter (`server/_core/kycClient.ts:336-355`) previously had no
service to call.

## What this detector IS — and what it is NOT

**Is:**
1. A **classical image-forensics heuristic ensemble**
   (`app/services/image_features.py`): moiré/screen-lattice FFT peaks,
   texture-deficit, high-frequency attenuation, color-gamut narrowness,
   edge-density, and JPEG recompression grid artifacts. This extends the same
   family of signals the platform already uses server-side
   (`server/middleware/livenessSecurityEnhancements.ts:232-292`) into a
   dedicated, testable service.
2. An **optional learned backend** (`app/services/onnx_backend.py`): if an
   operator mounts a real ONNX anti-spoofing model (e.g. a MiniFASNet-class
   face anti-spoofing export) at `DEEPFAKE_ONNX_MODEL_PATH` **and** confirms
   its output semantics (`DEEPFAKE_ONNX_OUTPUT_IS_FAKE_PROB=true`), its score
   is blended 60/40 with the heuristic ensemble.
3. **Fail-closed**: `is_real=true` only when a face is detected AND
   P(fake) ≤ 0.35. The uncertain band (0.35–0.50), any error, a missing
   face, or a broken detector all return `is_real=false`.

**Is NOT (no fabricated claims):**
- **No model weights ship in this repo or image.** There is no bundled
  "deepfake model" — anyone claiming otherwise is wrong.
- **No accuracy claim is made.** The heuristic thresholds are conservative
  engineering choices, not benchmark-calibrated values. Heuristic detectors
  are evadable by motivated attackers and by high-quality generative output.
- This is **one signal among several** — final identity decisions must also
  weigh liveness challenge results, face-match against the document, OCR
  fraud indicators, and registry (NIN/BVN) verification. Do not adjudicate
  identity on this service alone.

### ONNX model provenance requirements (operator duty)

If enabling the ONNX backend you MUST record in your deployment docs:
model name, source URL, license, training-data statement, and intended use.
Suitable openly licensed candidates: MiniFASNet-class anti-spoofing ONNX
exports (e.g. from the Silent-Face-Anti-Spoofing lineage, Apache-2.0). The
service refuses to use a model whose output semantics are unconfirmed, and
falls back to heuristic-only with a logged reason if loading fails.

## API (matches the TS adapters exactly)

- `POST /deepfake/detect` — request `{image_base64}` → response
  `{is_real, confidence, deepfake_probability, deepfake_type, analysis, ...}`.
- `GET /health` — status, active backend, whether an ONNX model is really
  loaded, and an explicit `capability_statement`.
- `GET /ready` — readiness + honest `onnx_load_error` when heuristic-only.

## Environment

| Var | Default | Notes |
|---|---|---|
| `PORT` | `8106` | Matches `.env.example` `DEEPFAKE_SERVICE_URL=http://deepfake-detection:8106`. |
| `DEEPFAKE_ONNX_MODEL_PATH` | unset | Path to operator-supplied ONNX model (mounted volume). |
| `DEEPFAKE_ONNX_OUTPUT_IS_FAKE_PROB` | unset | Must be `true` (after verifying model semantics) to enable the ONNX backend. |

## Dependency pins (2026-11-30, W7-B fix1)

`opencv-python-headless` is pinned `>=4.9.0,<5.0`: OpenCV 5.1.0 removed
`cv2.CascadeClassifier` (legacy C API), which the face-presence gate uses.
Verified by execution that a floor-only pin re-resolves to 5.1.0 and silently
disables face detection (service stays fail-closed, but can never verify).

## Decision policy (fail-closed)

| Evidence | Verdict |
|---|---|
| face found AND p(fake) ≤ 0.35 | `is_real=true`, type `none` |
| p(fake) ≥ 0.50 | reject, type `heuristic_spoof` / `onnx_flagged` |
| 0.35 < p(fake) < 0.50 | reject, type `uncertain` |
| no face / detector broken | reject, type `undetermined` |
| undecodable image | reject, type `error`, p=1.0 |

## Runbook

```bash
docker build -t deepfake-detection-service .
docker run --rm -p 8106:8106 deepfake-detection-service
curl -s localhost:8106/health
```

## Tests

```bash
pip install -e '.[dev]'
pytest tests/ -v
```

The tests pin the fail-closed invariant (`tests/test_decision.py`), the
heuristic signal sanity (`tests/test_heuristics.py`), and the adapter
contract shape (`tests/test_api.py`) — all without any model weights.
