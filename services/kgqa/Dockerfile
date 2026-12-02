# services/kgqa/Dockerfile
# 2026-12-02 W17-B: EPR-KGQA Service (NL→Cypher over insurance KG)
FROM python:3.11-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential libpq-dev && rm -rf /var/lib/apt/lists/*

COPY services/kgqa/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY proto/kgqa_v1.proto /app/proto/
RUN python -m grpc_tools.protoc \
    -I/app/proto \
    --python_out=/app \
    --grpc_python_out=/app \
    /app/proto/kgqa_v1.proto

COPY services/kgqa/ /app/services/kgqa/

ENV PYTHONPATH=/app
ENV PORT=8201

EXPOSE 8201

CMD ["python", "-m", "services.kgqa.server"]
