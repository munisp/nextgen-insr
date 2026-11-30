# document-ocr-engine

Identity and business document OCR service. **2026-11-30 (W7-B): packaged for
deployment (this Dockerfile/README); previously real code but undeployable.**

## What it actually is (honest capability statement)

| Component | Reality |
|---|---|
| Text extraction | **PaddleOCR** (real OCR, CPU) with Nigerian identity-document field extraction (`app/services/paddleocr_service.py` — NIN/BVN/passport/licence regexes, name/address keyword proximity) |
| Document classify/validate | **Classical-CV heuristics** (`app/services/visual_feature_service.py`). *Renamed from `vlm_service.py` on 2026-11-30 — it was never a vision-language model.* Weak signal: aspect-ratio/color/edge-density heuristics plus a tamper heuristic. Treat as one signal among several, never as authoritative authentication. |
| PDF/complex parsing | **Docling** (`app/services/docling_service.py`) with honest "docling not installed" degradation |

## API

- `POST /process-document` — **adapter contract** for `server/_core/kycClient.ts:989-1023`.
  Request `{image: <base64>, document_type: "nin"|"bvn-card"|"passport"|"drivers-licence"|"voter-card"}`,
  response `{fields, confidence, fraud_indicators, status}`. Fail-closed: extraction
  failure forces `confidence=0` + `ocr_extraction_failed` indicator, and every failed
  validation check becomes a fraud indicator — the consumer (`kyc.ts:527-531`) requires
  `confidence >= 0.6` AND zero indicators, so a degraded engine cannot produce a pass.
- `POST /api/v1/ocr/extract` — raw PaddleOCR extraction (`OCRRequest`/`OCRResponse`).
- `POST /api/v1/ocr/extract-and-validate` — combined extraction + heuristic validation.
- `POST /api/v1/document/classify` — heuristic visual classification.
- `POST /api/v1/document/validate` — heuristic authenticity checks.
- `POST /api/v1/document/parse` — Docling PDF parsing.
- `GET /health`, `GET /ready` — real liveness/readiness endpoints used by the Docker HEALTHCHECK.

## Dependency pins (2026-11-30, W7-B)

`paddleocr`/`paddlepaddle` are pinned `<3.0`: `paddleocr_service.py` uses the
PaddleOCR 2.x API (`use_angle_cls`, `use_gpu`, `show_log`,
`ocr.ocr(img, cls=True)`), which PaddleOCR 3.x removed (verified 3.7.0 raises
`ValueError: Unknown argument: use_gpu`). The image builds on python:3.11,
for which 2.x wheels exist.

## Environment

| Var | Default | Notes |
|---|---|---|
| `PORT` | `8103` | Listen port. |
| (platform) | — | Point `PADDLEOCR_SERVICE_URL=http://document-ocr-engine:8103` at this service (set in the platform `.env`; the TS adapter has no default URL — unconfigured means unavailable, by design). |

## Runbook

```bash
docker build -t document-ocr-engine .
docker run --rm -p 8103:8103 document-ocr-engine
curl -s localhost:8103/health
```

First OCR request per language lazily downloads PaddleOCR detection/recognition
weights from the official PaddleOCR model URLs (network access required on first
use, or pre-warm in an init job). CPU-only; no GPU is required or used.

## Tests

```bash
pip install -e '.[dev]'   # heavy: pulls paddleocr/paddlepaddle
pytest tests/             # mapping-layer unit tests run WITHOUT paddle installed
```
