# media-evidence-mjepa (W50, 2026-12-05)

Embedding evidence service for the insurance platform: fail-closed audio/video
embedding + probe scoring, built for the MJEPA architecture
(facebookresearch/MJEPA, MIT) or any encoder exposing
`embed_audio(bytes_io) / embed_video(bytes_io)`.

## Fail-closed contract

- `EMBEDDING_CHECKPOINT` is REQUIRED. Without it the service still boots (for
  `/health` observability) but every `/embed/*` endpoint returns **503** —
  embeddings are never fabricated.
- `EMBEDDING_WRAPPER` (e.g. `app.encoder:build_encoder`) is also required:
  it is called as `build(checkpoint_path, device="cpu")` and must return an
  object exposing `embed_audio` and `embed_video`. No fake architecture is
  hardcoded.
- `/score/duplicate` and `/score/consistency` are pure numpy cosine math on
  REAL embeddings handed back by the platform backend (stored in
  `media_evidence_embeddings`) — no fake scores, no hidden cache.

## Honest limits

- MJEPA upstream ships training/eval code only; a production checkpoint must
  be pre-trained by ops (upstream headline numbers come from AudioSet-2M +
  VideoMix2M GPU pretraining). This service is CPU-first inference only.
- Nigerian-accent / noisy-phone-audio adaptation requires a probe fine-tuned
  on platform data — not claimed here.

## Run

```
pip install .[cpu]
EMBEDDING_CHECKPOINT=/data/mjepa.pt EMBEDDING_WRAPPER=app.encoder:build_encoder \
  uvicorn app.main:app --port 8093
```

Endpoints: `GET /health`, `POST /embed/audio`, `POST /embed/video`,
`POST /score/duplicate`, `POST /score/consistency`.
