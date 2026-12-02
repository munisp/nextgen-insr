# services/model-governance/Dockerfile
# 2026-12-02 W17-B: ART Governance Harness (on-demand adversarial evaluation)
FROM python:3.11-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential libpq-dev && rm -rf /var/lib/apt/lists/*

COPY services/model-governance/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY services/model-governance/ /app/services/model-governance/
COPY services/gnn-fraud/ /app/services/gnn-fraud/
COPY proto/ /app/proto/

ENV PYTHONPATH=/app
ENV MODEL_VALIDATION_REPORTS_DIR=/app/reports

CMD ["python", "-m", "services.model_governance.harness", "--model-name", "gnn_fraud", "--model-version", "1.0.0"]
