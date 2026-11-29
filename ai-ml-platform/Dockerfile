# syntax=docker/dockerfile:1
# =============================================================================
# ai-ml-platform — unified image for the ML core (2026-11-30, W2-A,
# ml-audit §11 gap items 1 + 10).
#
# ONE image, TWO commands (selected via docker-compose `command:`):
#   inference  : uvicorn inference.api_server:app          (port 8000, /health)
#   continuous : uvicorn continuous_training.api:ct_app    (port 8001, /ct/health)
#
# CPU-only by design: torch comes from the official CPU wheel index and
# onnxruntime is vendored — every model in this repo is trained/served on
# CPU (ml-audit §5). No CUDA libraries are installed.
# =============================================================================

# ── Stage 1: dependency builder ──────────────────────────────────────────────
FROM python:3.12-slim AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /build

# CPU-only torch FIRST from the dedicated CPU index — installing it from the
# default PyPI index would drag in ~2GB of unused CUDA wheels.
ARG TORCH_VERSION=2.8.0
RUN pip install --prefix=/install "torch==${TORCH_VERSION}" \
        --index-url https://download.pytorch.org/whl/cpu

COPY requirements-docker.txt ./
RUN pip install --prefix=/install -r requirements-docker.txt

# ── Stage 2: runtime ─────────────────────────────────────────────────────────
FROM python:3.12-slim AS runtime

LABEL org.opencontainers.image.title="nextgen-insr-ai-ml-platform" \
      org.opencontainers.image.description="CPU inference + continuous training for the InsureTech AI/ML platform" \
      org.opencontainers.image.source="https://github.com/munisp/nextgen-insr"

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    # MLflow tracking server (compose service `mlflow`); the model registry
    # degrades to read-only legacy JSON mode if this is unset/unreachable.
    MLFLOW_TRACKING_URI=http://mlflow:5000 \
    # Health endpoint differs per command; compose overrides per service.
    HEALTHCHECK_PATH=/health \
    PORT=8000

RUN groupadd --system aiml && useradd --system --gid aiml --home /app aiml

COPY --from=builder /install /usr/local

WORKDIR /app
COPY --chown=aiml:aiml . /app

# Writable dirs for CT state (registry artifacts, watermarks, ingested data).
RUN mkdir -p /app/continuous_training/watermarks \
             /app/continuous_training/ingested_data \
             /app/continuous_training/logs \
    && chown -R aiml:aiml /app

USER aiml

EXPOSE 8000 8001

# HEALTHCHECK honors HEALTHCHECK_PATH so one image serves both commands:
# inference (/health) and continuous training (/ct/health). python is already
# in the image — no curl/wget dependency added.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD python -c "import os,sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8000')+os.environ.get('HEALTHCHECK_PATH','/health'), timeout=4).status==200 else 1)"

# Default command: inference API. The continuous-training API is started by
# overriding `command:` (see docker-compose.yml service `ai-ml-ct`).
CMD ["python", "-m", "uvicorn", "inference.api_server:app", "--host", "0.0.0.0", "--port", "8000"]
