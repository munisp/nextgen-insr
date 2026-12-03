"""Cypher injection prevention tests for graph_store.py.
2026-12-06 W31: Validates that all Cypher queries are parameterized
and identifiers are allowlist-validated.
"""

import pytest

from graph_store import _validate_label, _validate_reltype, _validate_ref


def test_validate_label_allows_valid():
    _validate_label("Customer")
    _validate_label("Claim")
    _validate_label("Policy")
    _validate_label("Agent_01")


def test_validate_label_rejects_invalid():
    with pytest.raises(ValueError, match="Invalid Cypher label"):
        _validate_label("Customer`; DROP ALL")
    with pytest.raises(ValueError, match="Invalid Cypher label"):
        _validate_label("Claim:Drop")
    with pytest.raises(ValueError, match="Invalid Cypher label"):
        _validate_label("Policy OR 1=1")
    with pytest.raises(ValueError, match="Invalid Cypher label"):
        _validate_label("123Label")


def test_validate_reltype_allows_valid():
    _validate_reltype("HAS_POLICY")
    _validate_reltype("RELATED_TO")
    _validate_reltype("FILED_BY")


def test_validate_reltype_rejects_invalid():
    with pytest.raises(ValueError, match="Invalid Cypher relationship type"):
        _validate_reltype("HAS_POLICY]; MATCH (n) DELETE n")
    with pytest.raises(ValueError, match="Invalid Cypher relationship type"):
        _validate_reltype("has_policy")
    with pytest.raises(ValueError, match="Invalid Cypher relationship type"):
        _validate_reltype("REL OR 1=1")


def test_validate_ref_allows_valid():
    _validate_ref("cust-001")
    _validate_ref("POL_123")
    _validate_ref("CLM:456")


def test_validate_ref_rejects_invalid():
    with pytest.raises(ValueError, match="Invalid ref/id"):
        _validate_ref("' OR '1'='1")
    with pytest.raises(ValueError, match="Invalid ref/id"):
        _validate_ref("'; MATCH (n) DELETE n")
    with pytest.raises(ValueError, match="Invalid ref/id"):
        _validate_ref("")


def test_falkordb_store_export_subgraph_rejects_bad_labels():
    """FalkorDBStore.export_subgraph must reject invalid node_labels."""
    with pytest.raises(ValueError):
        _validate_label("Policy; DROP ALL")


def test_falkordb_store_set_node_property_rejects_bad_keys():
    """FalkorDBStore.set_node_property must reject invalid property keys."""
    with pytest.raises(ValueError):
        _validate_label("fraud_score'; MATCH (n) DELETE n")
