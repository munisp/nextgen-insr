"""Incremental indexing pipeline: Postgres/MinIO → chunks → embeddings → pgvector + KG staging."""
# 2026-12-02 W17-A

from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import datetime, timezone
from typing import Any

import psycopg2
from psycopg2.extras import RealDictCursor

from indexing.config import IndexingConfig
from indexing.extract import chunk_text, extract_entities
from indexing.embed import Embedder

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(name)s] %(levelname)s: %(message)s")
logger = logging.getLogger("indexing.pipeline")


def ensure_watermark_table(conn: Any) -> None:
    with conn.cursor() as cur:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS indexing_watermark (
                id SERIAL PRIMARY KEY, source_table VARCHAR(64) NOT NULL UNIQUE,
                last_updated_at TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01',
                rows_processed BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """)
        conn.commit()


def get_watermark(conn: Any, source_table: str) -> datetime:
    with conn.cursor() as cur:
        cur.execute("SELECT last_updated_at FROM indexing_watermark WHERE source_table = %s", (source_table,))
        row = cur.fetchone()
        if row is None:
            cur.execute("INSERT INTO indexing_watermark (source_table) VALUES (%s)", (source_table,))
            conn.commit()
            return datetime.min.replace(tzinfo=timezone.utc)
        return row[0]


def set_watermark(conn: Any, source_table: str, watermark: datetime, rows: int) -> None:
    with conn.cursor() as cur:
        cur.execute("""
            INSERT INTO indexing_watermark (source_table, last_updated_at, rows_processed)
            VALUES (%s, %s, %s) ON CONFLICT (source_table) DO UPDATE SET
                last_updated_at = EXCLUDED.last_updated_at,
                rows_processed = indexing_watermark.rows_processed + EXCLUDED.rows_processed,
                updated_at = NOW()
        """, (source_table, watermark, rows))
        conn.commit()


def fetch_documents(conn: Any, source_table: str, watermark: datetime, limit: int = 1000) -> list[dict[str, Any]]:
    with conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute("""
            SELECT column_name FROM information_schema.columns
            WHERE table_name = %s AND column_name IN ('id', 'content', 'document_text', 'updated_at', 'file_url', 'document_url')
        """, (source_table,))
        cols = {r["column_name"] for r in cur.fetchall()}
        content_col = "content" if "content" in cols else ("document_text" if "document_text" in cols else None)
        if content_col is None:
            logger.warning("Table %s has no recognised content column; skipping", source_table)
            return []
        cur.execute(f"""
            SELECT id, {content_col} AS content, updated_at FROM {source_table}
            WHERE updated_at > %s ORDER BY updated_at ASC LIMIT %s
        """, (watermark, limit))
        return [dict(r) for r in cur.fetchall()]


def store_embeddings(conn: Any, source_table: str, source_id: int, chunks: list[str],
                     embeddings: list[list[float]], model_name: str) -> None:
    with conn.cursor() as cur:
        for idx, (chunk, emb) in enumerate(zip(chunks, embeddings)):
            cur.execute("""
                INSERT INTO doc_embeddings (source_table, source_id, chunk_index, chunk_text, embedding, model_name, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (source_table, source_id, chunk_index) DO UPDATE SET
                    chunk_text = EXCLUDED.chunk_text, embedding = EXCLUDED.embedding,
                    model_name = EXCLUDED.model_name, updated_at = NOW()
            """, (source_table, source_id, idx, chunk, emb, model_name))
        conn.commit()


def store_entities(conn: Any, source_table: str, source_id: int, entities: list[Any]) -> None:
    with conn.cursor() as cur:
        for ent in entities:
            cur.execute("""
                INSERT INTO kg_entity_staging (source_table, source_id, entity_type, entity_value, confidence, extracted_at)
                VALUES (%s, %s, %s, %s, %s, NOW()) ON CONFLICT DO NOTHING
            """, (source_table, source_id, ent.entity_type, ent.entity_value, ent.confidence))
        conn.commit()


def run_pipeline(cfg: IndexingConfig, source_table: str, embedder: Embedder, limit: int = 1000) -> int:
    conn = psycopg2.connect(cfg.postgres_dsn)
    try:
        ensure_watermark_table(conn)
        watermark = get_watermark(conn, source_table)
        docs = fetch_documents(conn, source_table, watermark, limit)
        if not docs:
            logger.info("No new documents in %s since %s", source_table, watermark)
            return 0
        processed = 0
        max_updated = watermark
        for doc in docs:
            text = doc.get("content") or ""
            if not text:
                continue
            chunks = chunk_text(text, cfg.chunk_size, cfg.chunk_overlap)
            if chunks:
                embeddings = embedder.encode(chunks)
                store_embeddings(conn, source_table, doc["id"], chunks, embeddings, cfg.embedding_model)
            entities = extract_entities(text)
            if entities:
                store_entities(conn, source_table, doc["id"], entities)
            processed += 1
            doc_updated = doc.get("updated_at")
            if doc_updated and doc_updated > max_updated:
                max_updated = doc_updated
        set_watermark(conn, source_table, max_updated, processed)
        logger.info("Processed %d documents from %s, watermark → %s", processed, source_table, max_updated)
        return processed
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Incremental document indexing pipeline")
    parser.add_argument("--source", default="claim_documents", help="Source table to index")
    parser.add_argument("--limit", type=int, default=1000, help="Max documents per run")
    args = parser.parse_args(argv)
    cfg = IndexingConfig.from_env()
    embedder = Embedder(cfg.embedding_model)
    try:
        processed = run_pipeline(cfg, args.source, embedder, limit=args.limit)
        logger.info("Indexing complete: %d documents", processed)
        return 0
    except Exception as e:
        logger.error("Indexing failed: %s", e)
        raise


if __name__ == "__main__":
    sys.exit(main())
