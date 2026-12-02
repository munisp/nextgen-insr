"""
tests/python/test_kgqa.py — EPR-KGQA tests.
2026-12-02 W17-B
"""

import os
import sys
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from services.kgqa.server import is_read_only_cypher, generate_cypher, OllamaKGQAClient


class TestReadOnlyEnforcement:
    def test_create_rejected(self):
        ok, reason = is_read_only_cypher("CREATE (n:Claim {id: 1})")
        assert not ok
        assert "create" in reason.lower()

    def test_merge_rejected(self):
        ok, reason = is_read_only_cypher("MERGE (n:Claim {id: 1})")
        assert not ok
        assert "merge" in reason.lower()

    def test_drop_rejected(self):
        ok, reason = is_read_only_cypher("DROP INDEX idx")
        assert not ok
        assert "drop" in reason.lower()

    def test_match_allowed(self):
        ok, reason = is_read_only_cypher("MATCH (c:Claim) RETURN c")
        assert ok
        assert reason is None

    def test_match_with_where_allowed(self):
        ok, reason = is_read_only_cypher("MATCH (c:Claim) WHERE c.amount > 1000 RETURN c")
        assert ok

    def test_case_insensitive_rejection(self):
        ok, reason = is_read_only_cypher("create (n)")
        assert not ok

    def test_comment_bypass_blocked(self):
        ok, reason = is_read_only_cypher("MATCH (c) // harmless\nCREATE (n)")
        assert not ok

    def test_block_comment_bypass_blocked(self):
        ok, reason = is_read_only_cypher("/* harmless */ CREATE (n)")
        assert not ok


class TestSchemaInjection:
    def test_schema_injection_produces_valid_cypher(self):
        """Schema-injection produces valid cypher for fixture schema.
        We mock the ollama client to avoid external dependency."""
        client = OllamaKGQAClient("http://localhost:19999", "test", 1.0)
        # Override generate to return deterministic cypher
        def mock_generate(prompt):
            return {"ok": True, "text": "MATCH (c:Claim)-[:FILED_BY]->(m:Member {ref: 'M-001'}) RETURN c", "model": "test"}
        client.generate = mock_generate

        cypher, latency, model = generate_cypher(
            "Find claims by member M-001",
            "schema",
            client,
            max_results=50
        )
        assert "MATCH" in cypher
        assert "M-001" in cypher
        assert "LIMIT" in cypher
        assert model == "test"


class TestLLMDownUnavailable:
    def test_ollama_down_raises(self):
        client = OllamaKGQAClient("http://localhost:19999", "test", 0.1)
        with pytest.raises(RuntimeError, match="ollama_unavailable"):
            generate_cypher("test", "schema", client)
