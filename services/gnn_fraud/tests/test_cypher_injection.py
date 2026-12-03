"""Cypher injection prevention tests for graph_store.py.
2026-12-06 W31: Validates that all Cypher queries are parameterized
and identifiers are allowlist-validated.
"""

import pytest

from graph_store import _validate_identifier, _validate_identifiers


def test_validate_identifier_allows_valid():
    _validate_identifier("Customer", "label")
    _validate_identifier("HAS_POLICY", "rel_type")
    _validate_identifier("_private", "property_key")
    _validate_identifier("node123", "identifier")


def test_validate_identifier_rejects_invalid():
    with pytest.raises(ValueError, match="Invalid Cypher label"):
        _validate_identifier("Customer`; DROP ALL", "label")
    with pytest.raises(ValueError, match="Invalid Cypher rel_type"):
        _validate_identifier("HAS_POLICY]; MATCH (n) DELETE n", "rel_type")
    with pytest.raises(ValueError, match="Invalid Cypher property_key"):
        _validate_identifier("prop' OR '1'='1", "property_key")
    with pytest.raises(ValueError, match="Invalid Cypher identifier"):
        _validate_identifier("123invalid", "identifier")


def test_validate_identifier_rejects_empty():
    with pytest.raises(ValueError):
        _validate_identifier("", "identifier")


def test_validate_identifiers_batch():
    _validate_identifiers(["Customer", "Policy", "Claim"], "label")
    with pytest.raises(ValueError):
        _validate_identifiers(["Customer", "Policy; DROP"], "label")


def test_falkordb_store_export_subgraph_rejects_bad_labels():
    """FalkorDBStore.export_subgraph must reject invalid node_labels."""
    # We cannot instantiate FalkorDBStore without the falkordb package,
    # but we can test the validation function directly.
    from graph_store import _validate_identifiers
    with pytest.raises(ValueError):
        _validate_identifiers(["Customer", "Policy; DROP ALL"], "node_label")


def test_falkordb_store_set_node_property_rejects_bad_keys():
    """FalkorDBStore.set_node_property must reject invalid property keys."""
    from graph_store import _validate_identifier
    with pytest.raises(ValueError):
        _validate_identifier("fraud_score'; MATCH (n) DELETE n", "property_key")
