# syntax=docker/dockerfile:1
# 2026-12-05 (W50): media-evidence-mjepa — embedding evidence service.
# CPU-only torch; runs as non-root; healthcheck hits GET /health.

FROM python:3.11-slim-bookworm AS builder
WORKDIR /build
COPY pyproject.toml ./
RUN pip install --no-cache-dir --prefix=/install .[cpu]

FROM python:3.11-slim-bookworm
ENV PYTHONUNBUFFERED=1
RUN useradd --system --uid 10001 --no-create-home mjepa
WORKDIR /app
COPY --from=builder /install /usr/local
COPY app ./app
USER mjepa
EXPOSE 8093
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD python -c "import urllib.request,sys;sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8093/health',timeout=4).status==200 else 1)"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8093"]
