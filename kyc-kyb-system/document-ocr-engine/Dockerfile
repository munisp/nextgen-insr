# syntax=docker/dockerfile:1
# 2026-11-30 (W7-B): production packaging for the document-ocr-engine
# (audit: onboarding-kyc-audit.md — "ADAPTER REAL, SERVICE UNPACKAGED").
# CPU-only PaddleOCR; runs as non-root; healthcheck hits the app's real
# GET /health route (app/main.py).

# ── Build stage: resolve and install Python dependencies ─────────────────────
FROM python:3.11-slim-bookworm AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# System libs needed to build/run wheels for paddle, opencv (via paddleocr),
# and pdf2image.
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
        poppler-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY pyproject.toml ./
COPY app ./app

# Install the package + runtime deps into an isolated prefix.
# CPU PaddleOCR only — no GPU/CUDA packages are installed.
RUN pip install --prefix=/install --no-cache-dir .

# ── Runtime stage ────────────────────────────────────────────────────────────
FROM python:3.11-slim-bookworm AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PORT=8103

# Runtime shared libraries only (no toolchain).
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
        poppler-utils \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system ocr && useradd --system --gid ocr --home /app ocr

COPY --from=builder /install /usr/local
WORKDIR /app
COPY --chown=ocr:ocr app ./app

USER ocr
EXPOSE 8103

# Honest healthcheck: the app's real /health endpoint (app/main.py), no
# invented route. Uses stdlib urllib — no curl dependency in the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD ["python", "-c", "import os,urllib.request;urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8103')+'/health',timeout=4)"]

# PaddleOCR model downloads are lazy on first OCR call per language; the
# 120s start-period above absorbs that for the healthcheck.
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8103} --workers 1"]
