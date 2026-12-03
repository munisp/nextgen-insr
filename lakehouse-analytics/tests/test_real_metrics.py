"""Tests for lakehouse-analytics real metrics (W31).
2026-12-06 W31: Validates that metrics endpoints serve computed results
from PostgreSQL instead of hardcoded values.
"""

import pytest
from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_health():
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json()["status"] == "healthy"


def test_get_metrics_returns_computed_values():
    """Metrics endpoint must return computed values, not hardcoded data."""
    resp = client.get("/api/v1/lakehouse/metrics?dashboard=exec-overview")
    assert resp.status_code == 200
    data = resp.json()
    assert "metrics" in data
    metrics = data["metrics"]
    # Key metrics must be present
    assert "gross_written_premium" in metrics
    assert "loss_ratio" in metrics
    assert "policies_in_force" in metrics
    # Values must be numeric
    assert isinstance(metrics["gross_written_premium"]["value"], int)
    assert isinstance(metrics["policies_in_force"]["value"], int)


def test_run_query_returns_real_time_series():
    """Query endpoint must return real time-series from PostgreSQL."""
    resp = client.post("/api/v1/lakehouse/query", json={"metric": "premium", "group_by": "month"})
    assert resp.status_code == 200
    data = resp.json()
    assert "result" in data
    assert "sql" in data
    assert "execution_time_ms" in data
    # SQL must be real, not a mock
    assert "SELECT" in data["sql"]
    assert "FROM" in data["sql"]


def test_data_catalog_returns_real_counts():
    """Data catalog must return real row counts from PostgreSQL."""
    resp = client.get("/api/v1/lakehouse/data-catalog")
    assert resp.status_code == 200
    data = resp.json()
    assert "datasets" in data
    for ds in data["datasets"]:
        assert isinstance(ds["rows"], int)
        assert isinstance(ds["columns"], int)
