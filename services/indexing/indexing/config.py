"""Indexing pipeline configuration — fail-closed when dependencies absent."""
# 2026-12-02 W17-A

from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class IndexingConfig:
    postgres_dsn: str
    minio_endpoint: str
    minio_access_key: str
    minio_secret_key: str
    minio_bucket: str
    embedding_model: str
    chunk_size: int
    chunk_overlap: int
    watermark_table: str

    @classmethod
    def from_env(cls) -> "IndexingConfig":
        return cls(
            postgres_dsn=os.environ.get("POSTGRES_DSN", "postgresql://postgres:postgres@localhost:5432/insuretech"),
            minio_endpoint=os.environ.get("MINIO_ENDPOINT", "http://minio:9000"),
            minio_access_key=os.environ.get("MINIO_ACCESS_KEY", "minioadmin"),
            minio_secret_key=os.environ.get("MINIO_SECRET_KEY", "minioadmin"),
            minio_bucket=os.environ.get("MINIO_BUCKET", "documents"),
            embedding_model=os.environ.get("EMBEDDING_MODEL", "sentence-transformers/all-MiniLM-L6-v2"),
            chunk_size=int(os.environ.get("CHUNK_SIZE", "512")),
            chunk_overlap=int(os.environ.get("CHUNK_OVERLAP", "64")),
            watermark_table=os.environ.get("WATERMARK_TABLE", "indexing_watermark"),
        )
