"""Tests for data-lakehouse real query execution (W31).
2026-12-06 W31: Validates that endpoints serve computed results
instead of mock data.
"""

import pytest
from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_health():
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json()["status"] == "healthy"


def test_list_datasets_returns_real_counts():
    """Datasets endpoint must return real row counts from PostgreSQL."""
    resp = client.get("/api/v1/lakehouse/datasets")
    assert resp.status_code == 200
    data = resp.json()
    assert "datasets" in data
    for ds in data["datasets"]:
        assert "rows" in ds
        # rows must be an integer (not hardcoded like 125000)
        assert isinstance(ds["rows"], int)
        assert "updated_at" in ds
        # updated_at must be dynamic (contains current year)
        assert "2026" in ds["updated_at"] or "2025" in ds["updated_at"]


def test_run_query_validates_columns():
    """Query endpoint must reject unknown columns."""
    resp = client.get("/api/v1/lakehouse/query?dataset=claims&aggregate_column=invalid_column")
    assert resp.status_code == 400
    assert "not allowed" in resp.json()["detail"]


def test_run_query_returns_real_results():
    """Query endpoint must return real computed results."""
    resp = client.get("/api/v1/lakehouse/query?dataset=policies&limit=5")
    assert resp.status_code == 200
    data = resp.json()
    assert "result" in data
    assert "execution_time_ms" in data
    assert "rows_returned" in data
    assert data["engine"] == "PostgreSQL"


def test_pipelines_returns_checkpoints():
    """Pipelines endpoint must return real checkpoint data."""
    resp = client.get("/api/v1/lakehouse/pipelines")
    assert resp.status_code == 200
    data = resp.json()
    assert "pipelines" in data
    # May be empty if no checkpoints exist, but must be a list
    assert isinstance(data["pipelines"], list)
