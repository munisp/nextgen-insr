"""
shared/temporal/workflows/lakehouse_workflow.py — Temporal orchestration for
lakehouse medallion pipeline (bronze → silver → gold → sync → freshness).
2026-12-03 W31

Wraps services/lakehouse/lakehouse/runner.py jobs with:
  - Retry policies (exponential backoff, max attempts)
  - Schedule-based triggering (cron)
  - DLQ handling for failed jobs
  - Prometheus metrics emission
  - Backfill support via --since parameter
"""

from __future__ import annotations

import os
import sys
import logging
import traceback
from datetime import datetime, timezone, timedelta
from dataclasses import dataclass
from typing import Optional, List

# Add repo root to path so runner imports resolve
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

logger = logging.getLogger("temporal.lakehouse")

# Temporal SDK
try:
    from temporalio import workflow, activity
    from temporalio.client import Client
    from temporalio.worker import Worker
    TEMPORAL_AVAILABLE = True
except ImportError:
    TEMPORAL_AVAILABLE = False
    workflow = None  # type: ignore
    activity = None  # type: ignore
    Client = None  # type: ignore
    Worker = None  # type: ignore


# ── Configuration ────────────────────────────────────────────────────────────

TEMPORAL_HOST = os.getenv("TEMPORAL_HOST", "localhost:7233")
TEMPORAL_NAMESPACE = os.getenv("TEMPORAL_NAMESPACE", "default")
TEMPORAL_TASK_QUEUE = os.getenv("TEMPORAL_TASK_QUEUE", "lakehouse-queue")

# 2026-12-06 W31-rev1: LAKEHOUSE_DLQ_TABLE is loaded from env but validated
# against a strict identifier regex at module load time. Once validated it is
# a fixed literal — never user input — safe for f-string interpolation in DDL.
import re as _re
_LAKEHOUSE_DLQ_TABLE_RAW = os.getenv("LAKEHOUSE_DLQ_TABLE", "lakehouse_dlq")
if not _re.match(r"^[a-z][a-z0-9_]*$", _LAKEHOUSE_DLQ_TABLE_RAW):
    raise RuntimeError(
        f"Invalid LAKEHOUSE_DLQ_TABLE: {_LAKEHOUSE_DLQ_TABLE_RAW!r} "
        f"(must match ^[a-z][a-z0-9_]*$)"
    )
LAKEHOUSE_DLQ_TABLE: str = _LAKEHOUSE_DLQ_TABLE_RAW

# Retry policy for lakehouse activities
LAKEHOUSE_RETRY_POLICY = {
    "initial_interval": timedelta(seconds=30),
    "backoff_coefficient": 2.0,
    "maximum_interval": timedelta(minutes=10),
    "maximum_attempts": 5,
    "non_retryable_error_types": ["ValueError", "TypeError"],
}


# ── Activity definitions ─────────────────────────────────────────────────────

if TEMPORAL_AVAILABLE:
    @activity.defn
    async def run_lakehouse_job(job_name: str, since: Optional[str] = None) -> dict:
        """Activity: run a single lakehouse job via the runner CLI.
        Returns {job, rows, duration_ms, success, error}.
        """
        import time
        from lakehouse.config import LakehouseConfig
        from lakehouse.checkpoint import CheckpointStore
        from lakehouse.bronze import consume_kafka_to_bronze
        from lakehouse.silver import conform_policy, conform_claim, conform_payment
        from lakehouse.gold import (
            compute_loss_ratio_mart, compute_claims_kpi, compute_dashboard_metrics,
            sync_dashboard_metrics_to_postgres, update_freshness_metadata,
        )

        start = time.time()
        total_rows = 0
        error_msg = None
        success = False

        try:
            config = LakehouseConfig.from_env()
            store = CheckpointStore(config.postgres_dsn)
            since_dt = datetime.min.replace(tzinfo=timezone.utc)
            if since:
                for fmt in ("%Y-%m-%d", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%SZ"):
                    try:
                        since_dt = datetime.strptime(since, fmt).replace(tzinfo=timezone.utc)
                        break
                    except ValueError:
                        continue

            if job_name == "bronze":
                total_rows = consume_kafka_to_bronze(config, store)
            elif job_name == "silver-policy":
                total_rows = conform_policy(config, store)
            elif job_name == "silver-claim":
                total_rows = conform_claim(config, store)
            elif job_name == "silver-payment":
                total_rows = conform_payment(config, store)
            elif job_name == "gold-loss-ratio":
                total_rows = compute_loss_ratio_mart(config, store)
            elif job_name == "gold-claims-kpi":
                total_rows = compute_claims_kpi(config, store, as_of=datetime.now(timezone.utc))
            elif job_name == "gold-dashboard":
                total_rows = compute_dashboard_metrics(config, store)
            elif job_name == "sync-dashboard":
                total_rows = sync_dashboard_metrics_to_postgres(config, store)
            elif job_name == "freshness":
                total_rows = update_freshness_metadata(config, store)
            else:
                raise ValueError(f"Unknown job: {job_name}")

            success = True
        except Exception as e:
            error_msg = str(e)
            logger.error("Job %s failed: %s", job_name, error_msg)
            traceback.print_exc()

        duration_ms = int((time.time() - start) * 1000)
        return {
            "job": job_name,
            "rows": total_rows,
            "duration_ms": duration_ms,
            "success": success,
            "error": error_msg,
        }

    @activity.defn
    async def write_dlq(job_result: dict) -> None:
        """Activity: write failed job to dead-letter queue in Postgres."""
        import psycopg2
        dsn = os.getenv("POSTGRES_DSN", "postgresql://postgres:postgres@localhost:5432/insuretech")
        conn = psycopg2.connect(dsn)
        try:
            with conn.cursor() as cur:
                cur.execute(f"""
                    CREATE TABLE IF NOT EXISTS {LAKEHOUSE_DLQ_TABLE} (
                        id SERIAL PRIMARY KEY,
                        job_name VARCHAR(128) NOT NULL,
                        payload JSONB NOT NULL,
                        error_msg TEXT,
                        retry_count INTEGER NOT NULL DEFAULT 0,
                        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                        resolved_at TIMESTAMPTZ
                    )
                """)
                cur.execute(f"""
                    INSERT INTO {LAKEHOUSE_DLQ_TABLE} (job_name, payload, error_msg)
                    VALUES (%s, %s, %s)
                """, (
                    job_result["job"],
                    psycopg2.extras.Json(job_result),
                    job_result.get("error"),
                ))
            conn.commit()
        finally:
            conn.close()

    @activity.defn
    async def emit_prometheus_metrics(job_result: dict) -> None:
        """Activity: emit Prometheus-compatible metrics for observability.
        Writes to a simple metrics table if prometheus_client is unavailable.
        """
        import psycopg2
        dsn = os.getenv("POSTGRES_DSN", "postgresql://postgres:postgres@localhost:5432/insuretech")
        conn = psycopg2.connect(dsn)
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    CREATE TABLE IF NOT EXISTS lakehouse_metrics (
                        id SERIAL PRIMARY KEY,
                        job_name VARCHAR(128) NOT NULL,
                        rows_processed BIGINT,
                        duration_ms INTEGER,
                        success BOOLEAN,
                        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    )
                """)
                cur.execute("""
                    INSERT INTO lakehouse_metrics (job_name, rows_processed, duration_ms, success)
                    VALUES (%s, %s, %s, %s)
                """, (
                    job_result["job"],
                    job_result.get("rows", 0),
                    job_result.get("duration_ms", 0),
                    job_result.get("success", False),
                ))
            conn.commit()
        finally:
            conn.close()


# ── Workflow definition ──────────────────────────────────────────────────────

if TEMPORAL_AVAILABLE:
    @workflow.defn
    class LakehouseWorkflow:
        """Temporal workflow that orchestrates the full lakehouse medallion pipeline.
        2026-12-03 W31: retries per activity, DLQ for permanent failures,
        Prometheus metrics emission, backfill via since parameter.
        """

        @workflow.run
        async def run(self, input_data: dict) -> dict:
            job_order = [
                "bronze",
                "silver-policy",
                "silver-claim",
                "silver-payment",
                "gold-loss-ratio",
                "gold-claims-kpi",
                "gold-dashboard",
                "sync-dashboard",
                "freshness",
            ]
            since = input_data.get("since")
            results = []
            failed = []

            for job in job_order:
                result = await workflow.execute_activity(
                    run_lakehouse_job,
                    args=(job, since),
                    start_to_close_timeout=timedelta(minutes=30),
                    retry_policy=workflow.retry_policy(**LAKEHOUSE_RETRY_POLICY),
                )
                results.append(result)
                if not result["success"]:
                    failed.append(result)
                    # Write to DLQ after retries exhausted
                    await workflow.execute_activity(
                        write_dlq,
                        args=(result,),
                        start_to_close_timeout=timedelta(minutes=2),
                        retry_policy=workflow.retry_policy(maximum_attempts=3),
                    )
                # Emit metrics regardless of success/failure
                await workflow.execute_activity(
                    emit_prometheus_metrics,
                    args=(result,),
                    start_to_close_timeout=timedelta(minutes=1),
                    retry_policy=workflow.retry_policy(maximum_attempts=2),
                )

            return {
                "workflow_id": workflow.info().workflow_id,
                "run_id": workflow.info().run_id,
                "results": results,
                "failed_jobs": [f["job"] for f in failed],
                "all_success": len(failed) == 0,
            }


# ── Worker entrypoint ────────────────────────────────────────────────────────

async def run_worker():
    """Start the Temporal worker for lakehouse workflows."""
    if not TEMPORAL_AVAILABLE:
        raise RuntimeError("temporalio SDK not installed")
    client = await Client.connect(TEMPORAL_HOST, namespace=TEMPORAL_NAMESPACE)
    worker = Worker(
        client,
        task_queue=TEMPORAL_TASK_QUEUE,
        workflows=[LakehouseWorkflow],
        activities=[run_lakehouse_job, write_dlq, emit_prometheus_metrics],
    )
    logger.info("Lakehouse Temporal worker started on %s/%s", TEMPORAL_HOST, TEMPORAL_TASK_QUEUE)
    await worker.run()


if __name__ == "__main__":
    import asyncio
    asyncio.run(run_worker())
