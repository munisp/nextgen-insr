# syntax=docker/dockerfile:1
# 2026-11-30 (W7-B): production packaging for the deepface-liveness-engine
# (audit: onboarding-kyc-audit.md — real challenge service, unpackaged).
# CPU-only TensorFlow/DeepFace; runs as non-root; healthcheck hits the app's
# real GET /health route (app/main.py).

# ── Build stage: resolve and install Python dependencies ─────────────────────
FROM python:3.11-slim-bookworm AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# System libs for opencv (deepface dep) and headless image ops.
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY pyproject.toml ./
COPY app ./app

RUN pip install --prefix=/install --no-cache-dir .

# ── Runtime stage ────────────────────────────────────────────────────────────
FROM python:3.11-slim-bookworm AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PORT=8104 \
    REDIS_URL=redis://redis:6379/0 \
    DEEPFACE_HOME=/app/.deepface

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system liveness && useradd --system --gid liveness --home /app liveness

COPY --from=builder /install /usr/local
WORKDIR /app
COPY --chown=liveness:liveness app ./app

# DeepFace downloads model weights (VGG-Face/Facenet512/ArcFace + retinaface
# detector) to DEEPFACE_HOME on startup (app/services/deepface_service.py
# preload_models). The dir must be writable by the non-root user.
RUN mkdir -p /app/.deepface && chown -R liveness:liveness /app/.deepface

USER liveness
EXPOSE 8104

# Honest healthcheck: the app's real /health endpoint (app/main.py), which
# reports the actually-loaded model list. Long start-period: first boot
# downloads model weights.
HEALTHCHECK --interval=30s --timeout=5s --start-period=300s --retries=3 \
    CMD ["python", "-c", "import os,urllib.request;urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8104')+'/health',timeout=4)"]

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8104} --workers 1"]
