"""
W29: OpenDAL connector tests — real round-trip via fs backend (tmp dir).
No mocks replacing OpenDAL itself.
"""
import os
import tempfile
from datetime import datetime, timezone

import pytest
import opendal

# Force fs backend for tests (non-production)
os.environ["OPENDAL_SCHEME"] = "fs"
os.environ["OPENDAL_FS_ROOT"] = tempfile.mkdtemp(prefix="opendal-test-")
os.environ["NODE_ENV"] = "test"

from lakehouse.connectors.tigerbeetle_connector import (
    _get_operator,
    _write_parquet,
    ACCOUNT_SCHEMA,
    TRANSFER_SCHEMA,
    BALANCE_HISTORY_SCHEMA,
)
from lakehouse.connectors.temporal_connector import (
    _get_operator as _get_temporal_operator,
    _write_parquet as _write_temporal_parquet,
    WORKFLOW_EXECUTION_SCHEMA,
    WORKFLOW_METRICS_SCHEMA,
)


class TestTigerbeetleConnector:
    def test_get_operator_fs(self):
        op = _get_operator()
        assert op is not None

    def test_write_parquet_empty_records(self):
        result = _write_parquet([], ACCOUNT_SCHEMA, "empty.parquet")
        assert result["status"] == "skip"
        assert result["rows"] == 0

    def test_write_parquet_accounts_round_trip(self):
        records = [
            {
                "account_id": "acc-1",
                "tenant_id": "t1",
                "ledger": 1,
                "code": 100,
                "debits_pending": 0,
                "debits_posted": 100,
                "credits_pending": 0,
                "credits_posted": 200,
                "balance": 100,
                "flags": 0,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "exported_at": datetime.now(timezone.utc).isoformat(),
            }
        ]
        key = "bronze/tigerbeetle/accounts/test_accounts.parquet"
        result = _write_parquet(records, ACCOUNT_SCHEMA, key)
        assert result["status"] == "ok"
        assert result["rows"] == 1
        assert result["key"] == key

        # Verify object exists via OpenDAL
        op = _get_operator()
        data = op.read(key)
        assert len(data) > 0

    def test_write_parquet_transfers(self):
        records = [
            {
                "transfer_id": "tx-1",
                "debit_account_id": "acc-a",
                "credit_account_id": "acc-b",
                "amount": 500,
                "currency_code": 566,
                "ledger": 1,
                "code": 10,
                "pending_id": "",
                "user_data_128": "",
                "user_data_64": 0,
                "user_data_32": 0,
                "flags": 0,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "tenant_id": "t1",
                "exported_at": datetime.now(timezone.utc).isoformat(),
            }
        ]
        key = "bronze/tigerbeetle/transfers/test_transfers.parquet"
        result = _write_parquet(records, TRANSFER_SCHEMA, key)
        assert result["status"] == "ok"
        assert result["rows"] == 1

    def test_write_parquet_balance_history(self):
        records = [
            {
                "account_id": "acc-1",
                "tenant_id": "t1",
                "ledger": 1,
                "debits_pending": 0,
                "debits_posted": 100,
                "credits_pending": 0,
                "credits_posted": 200,
                "balance": 100,
                "snapshot_ts": datetime.now(timezone.utc).isoformat(),
            }
        ]
        key = "silver/tigerbeetle/balance_history/test_balances.parquet"
        result = _write_parquet(records, BALANCE_HISTORY_SCHEMA, key)
        assert result["status"] == "ok"
        assert result["rows"] == 1


class TestTemporalConnector:
    def test_get_operator_fs(self):
        op = _get_temporal_operator()
        assert op is not None

    def test_write_parquet_workflow_executions(self):
        now = datetime.now(timezone.utc)
        records = [
            {
                "workflow_id": "wf-1",
                "run_id": "run-1",
                "workflow_type": "TestWorkflow",
                "namespace": "test-ns",
                "tenant_id": "t1",
                "status": "COMPLETED",
                "start_time": now,
                "close_time": now,
                "execution_time_ms": 1000,
                "task_queue": "default",
                "history_length": 5,
                "exported_at": now,
            }
        ]
        key = "bronze/temporal/executions/test_executions.parquet"
        result = _write_temporal_parquet(records, WORKFLOW_EXECUTION_SCHEMA, key)
        assert result["status"] == "ok"
        assert result["rows"] == 1

    def test_write_parquet_workflow_metrics(self):
        now = datetime.now(timezone.utc)
        records = [
            {
                "workflow_type": "TestWorkflow",
                "namespace": "test-ns",
                "tenant_id": "t1",
                "total_executions": 10,
                "completed": 8,
                "failed": 1,
                "timed_out": 0,
                "cancelled": 1,
                "running": 0,
                "avg_execution_time_ms": 1200.0,
                "p95_execution_time_ms": 2000.0,
                "p99_execution_time_ms": 2500.0,
                "snapshot_date": "2026-12-03",
                "exported_at": now,
            }
        ]
        key = "silver/temporal/workflow_metrics/test_metrics.parquet"
        result = _write_temporal_parquet(records, WORKFLOW_METRICS_SCHEMA, key)
        assert result["status"] == "ok"
        assert result["rows"] == 1
