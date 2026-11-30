# deepface-liveness-engine

Liveness detection (active challenge + passive anti-spoof) and face
verification service. **2026-11-30 (W7-B): packaged for deployment (this
Dockerfile/README); previously real code but undeployable.**

## What it actually is (honest capability statement)

- **DeepFace** (serengil/deepface) face verification / analysis / embeddings with
  retinaface detection and DeepFace's built-in anti-spoofing flag.
- **Multi-signal passive anti-spoof heuristic** (`deepface_service.py
  _detect_spoof_indicators`): texture / FFT high-frequency / edge-density /
  color-range analysis — real code, heuristic strength; one signal among several.
- **Active challenge sessions** (`liveness_challenge.py`): blink (eye aspect
  ratio), head-turn (yaw range), smile (emotion transition). Multi-frame,
  Redis-bound with 10-minute TTL and single-use completion (`GETDEL`), with an
  in-memory fallback when Redis is unavailable.

## API (all under `/api/v1` except health)

- `POST /api/v1/liveness/detect` — passive liveness (single frame). Response
  `details` includes `facial_area` ({x,y,w,h} retinaface bbox, null when no
  face) — 2026-11-30 (W7-B fix1): exposed so multi-frame challenge callers can
  derive yaw-movement evidence across frames.
- `POST /api/v1/liveness/challenge/start|frame|complete` — active challenge session.
- `POST /api/v1/face/verify` — 1:1 selfie vs document photo.
- `POST /api/v1/face/analyze` — age/gender/emotion attributes.
- `POST /api/v1/face/embedding` — embedding vector.
- `GET /health`, `GET /ready` — real endpoints used by the Docker HEALTHCHECK;
  `/ready` reports the actually-loaded model list.

## Environment

| Var | Default | Notes |
|---|---|---|
| `PORT` | `8104` | Listen port (the `.env.example` liveness slot). |
| `REDIS_URL` | `redis://redis:6379/0` | Challenge session store; falls back to in-memory (single-replica only) if unreachable. |
| `DEEPFACE_HOME` | `/app/.deepface` | Model weight cache; weights are downloaded from upstream sources on first boot. |

### Platform wiring (2026-11-30, W7-B finding)

- `KYC_SERVICE_URL` (legacy video-KYC challenge, `kycClient.ts:931-975`) targets
  `/create_challenge` + `/respond_challenge/{id}` — a **different route shape**
  than this engine's `/api/v1/liveness/challenge/*`. This engine can back the
  multi-frame liveness upgrade (see W7-B report §multi-frame patch) but the
  legacy adapter does not match it today.
- `DEEPFACE_SERVICE_URL` adapters (`kycClient.ts:481-874`) target `/verify`,
  `/anti-spoof`, `/gallery/*` — also a different route shape. Route-shape
  alignment (adapter update or engine compat shim) is outstanding and tracked
  in the W7-B report; it is NOT silently assumed to work.

## Runbook

```bash
docker build -t deepface-liveness-engine .
docker run --rm -p 8104:8104 -e REDIS_URL=redis://host.docker.internal:6379/0 deepface-liveness-engine
curl -s localhost:8104/health
```

First boot downloads DeepFace model weights (VGG-Face, Facenet512, ArcFace,
retinaface detector) — requires outbound network on first start, or pre-warm
`DEEPFACE_HOME` via a volume/init job. CPU-only.

Startup also validates `preload_models()`; models that fail to load are logged
and absent from `/health`'s `models_loaded` — the service stays up honestly
degraded rather than claiming models it does not have.
