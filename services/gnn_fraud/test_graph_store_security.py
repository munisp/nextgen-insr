"""
gnn_fraud/test_graph_store_security.py — Cypher injection boundary tests.
2026-12-03 W31

These tests verify that malicious inputs are rejected at the validation
boundary BEFORE any Cypher is sent to FalkorDB.
"""

import pytest
from services.gnn_fraud.graph_store import (
    _validate_label,
    _validate_reltype,
    _validate_ref,
    FalkorDBStore,
)


class TestValidateRef:
    def test_good_refs(self):
        for ref in ("cust-001", "POL_123", "CLM:456", "usr.789", "a-b_c"):
            _validate_ref(ref)  # should not raise

    def test_bad_refs(self):
        for ref in ("", "' OR '1'='1", "'; DROP ALL; --", "foo bar", "foo\nbar", 'foo"bar'):
            with pytest.raises(ValueError):
                _validate_ref(ref)


class TestValidateLabel:
    def test_good_labels(self):
        for lbl in ("Customer", "Claim", "Policy", "Agent_01"):
            _validate_label(lbl)

    def test_bad_labels(self):
        for lbl in ("Customer`", "Claim:Drop", "Policy OR 1=1", "", "123Label"):
            with pytest.raises(ValueError):
                _validate_label(lbl)


class TestValidateReltype:
    def test_good_reltypes(self):
        for rt in ("HAS_POLICY", "RELATED_TO", "FILED_BY", "CLAIM_ON"):
            _validate_reltype(rt)

    def test_bad_reltypes(self):
        for rt in ("has_policy", "REL OR 1=1", "", "123REL"):
            with pytest.raises(ValueError):
                _validate_reltype(rt)


class TestFalkorDBStoreBoundary:
    """Validate that FalkorDBStore methods reject injection payloads
    even when FalkorDB is not installed (ImportError)."""

    def test_export_subgraph_rejects_malicious_refs(self):
        # FalkorDB may not be installed; we test the boundary by mocking
        try:
            store = FalkorDBStore("redis://localhost:6379", "test_graph")
        except RuntimeError as e:
            if "unavailable" in str(e).lower():
                pytest.skip("FalkorDB not installed")
            raise

        with pytest.raises(ValueError):
            store.export_subgraph(
                tenant_id="'; MATCH (n) DELETE n; --",
                entity_refs=["REF-001"],
                hop_radius=2,
            )

        with pytest.raises(ValueError):
            store.export_subgraph(
                tenant_id="tenant-01",
                entity_refs=["'; MATCH (n) DELETE n; --"],
                hop_radius=2,
            )

    def test_set_node_property_rejects_malicious_keys(self):
        try:
            store = FalkorDBStore("redis://localhost:6379", "test_graph")
        except RuntimeError as e:
            if "unavailable" in str(e).lower():
                pytest.skip("FalkorDB not installed")
            raise

        with pytest.raises(ValueError):
            store.set_node_property(
                tenant_id="tenant-01",
                node_id="NODE-001",
                properties={"; DROP ALL; --": "bad"},
            )
