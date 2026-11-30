# syntax=docker/dockerfile:1
# 2026-11-30 (W7-B): deepfake-detection-service — greenfield implementation
# behind the existing DEEPFAKE_SERVICE_URL (:8106) adapter contract.
# Ships NO model weights; non-root; healthcheck hits the real /health route.

# ── Build stage ──────────────────────────────────────────────────────────────
FROM python:3.11-slim-bookworm AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        libgl1 \
        libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY pyproject.toml ./
COPY app ./app
RUN pip install --prefix=/install --no-cache-dir .

# ── Runtime stage ────────────────────────────────────────────────────────────
FROM python:3.11-slim-bookworm AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PORT=8106

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 \
        libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system deepfake && useradd --system --gid deepfake --home /app deepfake

COPY --from=builder /install /usr/local
WORKDIR /app
COPY --chown=deepfake:deepfake app ./app

# Optional operator-supplied ONNX model mount point (empty by design — no
# weights ship in this image; see README provenance requirements).
RUN mkdir -p /models && chown -R deepfake:deepfake /models

USER deepfake
EXPOSE 8106

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["python", "-c", "import os,urllib.request;urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8106')+'/health',timeout=4)"]

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8106} --workers 1"]
