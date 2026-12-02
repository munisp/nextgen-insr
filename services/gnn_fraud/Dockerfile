# services/gnn-fraud/Dockerfile
# 2026-12-02 W17-B: GNN Fraud Scoring Service (PyTorch Geometric + gRPC)
FROM python:3.11-slim

WORKDIR /app

# Install system deps for PyG compilation (if needed) and protobuf compiler
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential libpq-dev && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy protobuf contract (external, versioned)
COPY proto/gnn_fraud_v1.proto /app/proto/
RUN python -m grpc_tools.protoc \
    -I/app/proto \
    --python_out=/app \
    --grpc_python_out=/app \
    /app/proto/gnn_fraud_v1.proto

# Copy service code
COPY services/gnn-fraud/ /app/services/gnn-fraud/
COPY services/gnn-fraud/models/ /app/models/

ENV PYTHONPATH=/app
ENV PORT=8200
ENV MODEL_ARTIFACTS_DIR=/app/models

EXPOSE 8200

CMD ["python", "-m", "services.gnn_fraud.server"]
