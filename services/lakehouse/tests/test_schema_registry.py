"""Tests for lakehouse schema registry (W31).
2026-12-06 W31: Validates schema registration, compatibility checking,
and record validation.
"""

import pytest

from lakehouse.schema_registry import SchemaRegistry, BRONZE_EVENT_SCHEMA


class FakeConnection:
    """Minimal fake for psycopg2 connection used by SchemaRegistry."""

    def __init__(self):
        self.queries = []
        self.committed = False

    def cursor(self):
        return FakeCursor(self)

    def commit(self):
        self.committed = True

    def close(self):
        pass


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn
        self.rows = []

    def execute(self, sql, params=None):
        self.conn.queries.append((sql, params))

    def fetchone(self):
        if self.rows:
            return self.rows.pop(0)
        return None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass


def test_schema_registry_init_creates_table(monkeypatch):
    connections = []

    def fake_connect(dsn):
        conn = FakeConnection()
        connections.append(conn)
        return conn

    monkeypatch.setattr("psycopg2.connect", fake_connect)
    reg = SchemaRegistry("postgresql://test")
    assert len(connections) == 1
    queries = [q[0] for q in connections[0].queries]
    assert any("CREATE TABLE IF NOT EXISTS lakehouse_schema_registry" in q for q in queries)


def test_check_compatibility_backward():
    from lakehouse.schema_registry import SchemaRegistry
    reg = SchemaRegistry.__new__(SchemaRegistry)
    old = {"required": ["a", "b"], "properties": {"a": {"type": "string"}}}
    new_ok = {"required": ["a", "b"], "properties": {"a": {"type": "string"}, "c": {"type": "string"}}}
    new_bad = {"required": ["a"], "properties": {"a": {"type": "string"}}}
    assert reg._check_compatibility(old, new_ok, "BACKWARD") is True
    assert reg._check_compatibility(old, new_bad, "BACKWARD") is False


def test_check_compatibility_forward():
    from lakehouse.schema_registry import SchemaRegistry
    reg = SchemaRegistry.__new__(SchemaRegistry)
    old = {"required": ["a"], "properties": {"a": {"type": "string"}}}
    new_ok = {"required": ["a"], "properties": {"a": {"type": "string"}, "c": {"type": "string"}}}
    new_bad = {"required": ["a", "c"], "properties": {"a": {"type": "string"}, "c": {"type": "string"}}}
    assert reg._check_compatibility(old, new_ok, "FORWARD") is True
    assert reg._check_compatibility(old, new_bad, "FORWARD") is False


def test_validate_record():
    from lakehouse.schema_registry import SchemaRegistry
    reg = SchemaRegistry.__new__(SchemaRegistry)
    reg._cache = {}
    reg.postgres_dsn = ""

    # Inject a schema directly
    from lakehouse.schema_registry import SchemaVersion
    reg._cache["test.subject"] = SchemaVersion(
        subject="test.subject",
        version=1,
        schema_type="json",
        schema={
            "type": "object",
            "required": ["event_id"],
            "properties": {
                "event_id": {"type": "string"},
                "count": {"type": "integer"},
            },
        },
        compatibility="BACKWARD",
        created_at="2026-12-06T00:00:00Z",
    )

    errors = reg.validate_record("test.subject", {"event_id": "e1", "count": 42})
    assert errors == []

    errors = reg.validate_record("test.subject", {"count": 42})
    assert any("Missing required field: event_id" in e for e in errors)

    errors = reg.validate_record("test.subject", {"event_id": 123})
    assert any("expected string" in e for e in errors)
