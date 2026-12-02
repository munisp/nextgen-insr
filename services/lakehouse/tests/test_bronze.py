"""Bronze writer tests: idempotency, dedupe, envelope parsing."""
# 2026-12-02 W17-A

import json
from datetime import datetime, timezone

import pandas as pd

from lakehouse.bronze import _parse_envelope, append_to_bronze

SAMPLE_ENVELOPE = {
    "event_id": "evt-001", "event_type": "claim.notified", "source": "claims-engine",
    "version": "1.0", "correlation_id": "corr-abc", "causation_id": "cau-xyz",
    "timestamp": 1704067200.0,
    "payload": {"claim_no": "CLM-001", "policy_no": "POL-001"},
}


def test_parse_envelope_go_shape():
    env = _parse_envelope(json.dumps(SAMPLE_ENVELOPE).encode())
    assert env["event_id"] == "evt-001"
    assert env["event_type"] == "claim.notified"
    assert env["producing_service"] == "claims-engine"
    assert env["schema_version"] == "1.0"
    assert env["correlation_id"] == "corr-abc"
    assert env["causation_id"] == "cau-xyz"
    assert env["event_date"] == datetime(2024, 1, 1, tzinfo=timezone.utc).date()


def test_parse_envelope_ts_shape():
    ts_env = {
        "id": "evt-002", "type": "policy.created", "source": "policy-service",
        "version": "2.0", "correlationId": "corr-def", "causationId": "cau-uvw",
        "timestamp": 1704153600000, "payload": {"policy_no": "POL-002"},
    }
    env = _parse_envelope(json.dumps(ts_env).encode())
    assert env["event_id"] == "evt-002"
    assert env["event_type"] == "policy.created"
    assert env["correlation_id"] == "corr-def"


def test_append_idempotent(tmp_path):
    records = [{
        "event_id": "evt-001", "event_type": "claim.notified",
        "producing_service": "claims-engine", "schema_version": "1.0",
        "correlation_id": "corr-abc", "causation_id": "cau-xyz",
        "timestamp": datetime(2024, 1, 1, tzinfo=timezone.utc),
        "event_date": datetime(2024, 1, 1, tzinfo=timezone.utc).date(),
        "topic": "claims.events", "partition": 0, "offset": 42,
        "payload_json": '{"claim_no":"CLM-001"}', "envelope_json": "{}",
        "ingested_at": datetime(2024, 1, 1, tzinfo=timezone.utc),
    }]
    path = str(tmp_path / "bronze")
    n1 = append_to_bronze(records, path, {})
    assert n1 == 1
    n2 = append_to_bronze(records, path, {})
    assert n2 == 0
    dt = pd.read_parquet(path)
    assert len(dt) == 1
    assert dt.iloc[0]["offset"] == 42
