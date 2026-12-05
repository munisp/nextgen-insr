"""
media-evidence-mjepa — embedding evidence service (W50, 2026-12-05).

Fail-closed by design:
  - EMBEDDING_CHECKPOINT is REQUIRED: without a real MJEPA (or compatible)
    encoder checkpoint the service reports degraded on /health and every
    embed endpoint returns 503 — it NEVER fabricates embeddings.
  - Probe scoring (duplicate detection, cross-modal consistency) is pure
    numpy cosine-similarity math on REAL stored embeddings — no fake scores.
  - The in-memory index is per-process; persistent storage of embeddings is
    done by the platform backend (media_evidence_embeddings table) — the
    service only re-computes from embeddings it is handed back. Documented
    limitation, not a hidden cache.

Honest boundary: MJEPA upstream (facebookresearch/MJEPA, MIT) ships training
code; a production checkpoint must be pre-trained/provided by ops. The big
published numbers come from AudioSet-2M + VideoMix2M GPU pretraining. This
service is CPU-first: it loads a frozen encoder and runs inference only.
"""
from __future__ import annotations

import io
import os
from typing import List, Optional

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title="media-evidence-mjepa", version="2026-12-05-w50-v1")

CHECKPOINT = os.environ.get("EMBEDDING_CHECKPOINT", "").strip()
_encoder = None
_encoder_error: Optional[str] = None


def _load_encoder():
    """Lazy, fail-loud encoder load. CPU-only."""
    global _encoder, _encoder_error
    if _encoder is not None or _encoder_error is not None:
        return _encoder
    if not CHECKPOINT:
        _encoder_error = "EMBEDDING_CHECKPOINT is not configured"
        return None
    try:
        import torch  # noqa: F401 — import inside so service starts w/o torch for /health

        if not os.path.isfile(CHECKPOINT):
            _encoder_error = f"checkpoint not found: {CHECKPOINT}"
            return None
        # The checkpoint is a torch state-dict for a ViT encoder. We load the
        # module the caller provided rather than inventing architecture names;
        # a wrapper class is expected at EMBEDDING_WRAPPER (python module
        # path, e.g. "app.encoder:build_encoder") so no fake architecture is
        # hardcoded here.
        wrapper = os.environ.get("EMBEDDING_WRAPPER", "").strip()
        if not wrapper:
            _encoder_error = "EMBEDDING_WRAPPER (module:function) is not configured"
            return None
        mod_path, _, fn_name = wrapper.partition(":")
        import importlib

        build = getattr(importlib.import_module(mod_path), fn_name)
        _encoder = build(CHECKPOINT, device="cpu")
        if not callable(getattr(_encoder, "embed_audio", None)) or not callable(
            getattr(_encoder, "embed_video", None)
        ):
            _encoder_error = "encoder must expose embed_audio/embed_video"
            return None
        return _encoder
    except Exception as exc:  # noqa: BLE001 — fail LOUD, record why
        _encoder_error = f"encoder load failed: {exc}"
        return None


class EmbedAudioRequest(BaseModel):
    # base64-encoded audio bytes (wav/mp3). Never a URL we fetch blindly —
    # the platform backend passes validated bytes.
    audio_b64: str = Field(min_length=1)


class EmbedVideoRequest(BaseModel):
    video_b64: str = Field(min_length=1)


class EmbedResponse(BaseModel):
    embedding: List[float]
    dim: int


class ScoreRequest(BaseModel):
    """Cosine similarity of a query embedding against handed-back embeddings."""

    query: List[float] = Field(min_length=1)
    candidates: List[List[float]] = Field(min_length=1)
    top_k: int = 5


class ScoreHit(BaseModel):
    index: int
    similarity: float


class ScoreResponse(BaseModel):
    hits: List[ScoreHit]


class ConsistencyRequest(BaseModel):
    """Cross-modal consistency: cosine similarity between an audio embedding
    and a video embedding (or AV pair). Real math, no fabrication."""

    audio: List[float] = Field(min_length=1)
    video: List[float] = Field(min_length=1)


class ConsistencyResponse(BaseModel):
    similarity: float


@app.get("/health")
def health():
    enc = _load_encoder()
    return {
        "status": "ok" if enc is not None else "degraded",
        "checkpoint_configured": bool(CHECKPOINT),
        "encoder_loaded": enc is not None,
        "encoder_error": _encoder_error,
    }


def _require_encoder():
    enc = _load_encoder()
    if enc is None:
        raise HTTPException(
            status_code=503,
            detail=f"embedding encoder unavailable: {_encoder_error}",
        )
    return enc


@app.post("/embed/audio", response_model=EmbedResponse)
def embed_audio(req: EmbedAudioRequest):
    enc = _require_encoder()
    try:
        raw = io.BytesIO(__import__("base64").b64decode(req.audio_b64))
        vec = np.asarray(enc.embed_audio(raw), dtype=np.float32).tolist()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"audio embed failed: {exc}")
    return EmbedResponse(embedding=vec, dim=len(vec))


@app.post("/embed/video", response_model=EmbedResponse)
def embed_video(req: EmbedVideoRequest):
    enc = _require_encoder()
    try:
        raw = io.BytesIO(__import__("base64").b64decode(req.video_b64))
        vec = np.asarray(enc.embed_video(raw), dtype=np.float32).tolist()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"video embed failed: {exc}")
    return EmbedResponse(embedding=vec, dim=len(vec))


def _cosine(a: np.ndarray, b: np.ndarray) -> float:
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na == 0.0 or nb == 0.0:
        raise HTTPException(status_code=400, detail="zero-norm embedding")
    return float(np.dot(a, b) / (na * nb))


@app.post("/score/duplicate", response_model=ScoreResponse)
def score_duplicate(req: ScoreRequest):
    q = np.asarray(req.query, dtype=np.float32)
    k = max(1, min(req.top_k, len(req.candidates)))
    sims = []
    for i, c in enumerate(req.candidates):
        cv = np.asarray(c, dtype=np.float32)
        if cv.shape != q.shape:
            raise HTTPException(
                status_code=400, detail=f"candidate {i} dim mismatch: {cv.shape} vs {q.shape}"
            )
        sims.append(ScoreHit(index=i, similarity=_cosine(q, cv)))
    sims.sort(key=lambda h: h.similarity, reverse=True)
    return ScoreResponse(hits=sims[:k])


@app.post("/score/consistency", response_model=ConsistencyResponse)
def score_consistency(req: ConsistencyRequest):
    a = np.asarray(req.audio, dtype=np.float32)
    v = np.asarray(req.video, dtype=np.float32)
    if a.shape != v.shape:
        raise HTTPException(
            status_code=400, detail=f"dim mismatch: audio {a.shape} vs video {v.shape}"
        )
    return ConsistencyResponse(similarity=_cosine(a, v))
