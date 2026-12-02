"""Postgres-backed checkpointing for idempotent lakehouse jobs."""
# 2026-12-02 W17-A

from __future__ import annotations

import contextlib
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import psycopg2
from psycopg2.extras import RealDictCursor


@dataclass(frozen=True)
class Checkpoint:
    job_name: str
    table_name: str
    checkpoint: datetime
    row_count: int
    run_at: datetime
    duration_ms: int | None
    success: bool
    error_msg: str | None


class CheckpointStore:
    def __init__(self, dsn: str) -> None:
        self.dsn = dsn

    @contextlib.contextmanager
    def _conn(self):
        conn = psycopg2.connect(self.dsn)
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def get(self, job_name: str, table_name: str) -> Checkpoint | None:
        with self._conn() as conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cur:
                cur.execute(
                    """SELECT job_name, table_name, checkpoint, row_count,
                           run_at, duration_ms, success, error_msg
                    FROM lakehouse_checkpoints
                    WHERE job_name = %s AND table_name = %s
                    ORDER BY run_at DESC LIMIT 1""",
                    (job_name, table_name),
                )
                row = cur.fetchone()
                if row is None:
                    return None
                return Checkpoint(
                    job_name=row["job_name"],
                    table_name=row["table_name"],
                    checkpoint=row["checkpoint"],
                    row_count=row["row_count"],
                    run_at=row["run_at"],
                    duration_ms=row["duration_ms"],
                    success=row["success"],
                    error_msg=row["error_msg"],
                )

    def save(self, job_name: str, table_name: str, checkpoint: datetime,
             row_count: int, duration_ms: int | None = None,
             success: bool = True, error_msg: str | None = None) -> None:
        with self._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """INSERT INTO lakehouse_checkpoints
                        (job_name, table_name, checkpoint, row_count, run_at, duration_ms, success, error_msg)
                    VALUES (%s, %s, %s, %s, NOW(), %s, %s, %s)
                    ON CONFLICT (job_name, table_name)
                    DO UPDATE SET checkpoint = EXCLUDED.checkpoint,
                        row_count = EXCLUDED.row_count, run_at = EXCLUDED.run_at,
                        duration_ms = EXCLUDED.duration_ms, success = EXCLUDED.success,
                        error_msg = EXCLUDED.error_msg""",
                    (job_name, table_name, checkpoint, row_count, duration_ms, success, error_msg),
                )

    def list_jobs(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cur:
                cur.execute(
                    """SELECT job_name, table_name, checkpoint, row_count, run_at, success
                    FROM lakehouse_checkpoints ORDER BY run_at DESC"""
                )
                return [dict(r) for r in cur.fetchall()]
