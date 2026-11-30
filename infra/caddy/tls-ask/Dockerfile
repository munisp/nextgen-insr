# ─── InsurePortal Caddy On-Demand-TLS ask endpoint ───────────────────────────
# 2026-11-30 (W6): tiny fail-closed authorization service behind Caddy's
# `on_demand_tls { ask ... }`. Read-only against the tenant registry
# (tenants / tenant_branding). See app.py header for the contract.
FROM python:3.12-alpine

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .

# Run as non-root.
RUN adduser -D -u 10001 tlsask
USER tlsask

EXPOSE 8077

# Real liveness probe (std lib only — alpine python has no curl/wget).
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8077/healthz', timeout=3)"

CMD ["python", "app.py"]
