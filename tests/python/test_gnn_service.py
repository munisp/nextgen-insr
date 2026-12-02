"""
tests/python/test_gnn_service.py — GNN service tests.
2026-12-02 W17-B

Runtime boundary: torch/torch_geometric may be unavailable in sandbox.
Tests verify structure + light deps, and skip torch-dependent tests honestly.
"""

import os
import sys
import json
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from services.gnn_fraud.model import ModelCard, GraphSAGEScorer
from services.gnn_fraud.graph_store import FalkorDBStore, Neo4jStore
from services.gnn_fraud.server import GraphStoreFactory

# Check heavy deps availability
try:
    import torch
    from torch_geometric.nn import SAGEConv
    TORCH_AVAILABLE = True
except ImportError:
    TORCH_AVAILABLE = False

try:
    from falkordb import FalkorDB
    FALKORDB_AVAILABLE = True
except ImportError:
    FALKORDB_AVAILABLE = False


class TestModelCard:
    def test_load_default(self, tmp_path):
        card = ModelCard.load(str(tmp_path))
        assert card.owner == "W17-B"
        assert card.architecture == "GraphSAGE-2L"

    def test_load_from_md(self, tmp_path):
        md = tmp_path / "MODEL_CARD.md"
        md.write_text("""---
owner: TestOwner
purpose: TestPurpose
version: 2.0.0
validation_ref: ref.json
---
""")
        card = ModelCard.load(str(tmp_path))
        assert card.owner == "TestOwner"
        assert card.version == "2.0.0"


class TestGraphStoreFactory:
    def test_defaults_to_falkordb(self):
        # Without env override, factory attempts FalkorDB
        try:
            store = GraphStoreFactory.create()
            assert store.store_type() == "falkordb"
        except RuntimeError as e:
            # Expected in sandbox without falkordb
            assert "falkordb" in str(e).lower()


class TestGraphSAGEScorer:
    @pytest.mark.skipif(not TORCH_AVAILABLE, reason="torch unavailable in sandbox")
    def test_from_checkpoint_missing(self, tmp_path):
        # No checkpoint — should warn and create random-init model
        card = ModelCard.load(str(tmp_path))
        # Create minimal model dir
        os.makedirs(tmp_path / "models", exist_ok=True)
        scorer = GraphSAGEScorer.from_checkpoint(str(tmp_path / "models"))
        assert scorer.model_card.version == card.version

    @pytest.mark.skipif(not TORCH_AVAILABLE, reason="torch unavailable in sandbox")
    def test_predict_fixture_graph(self):
        nodes = [
            {"id": "CLM-001", "label": "Claim"},
            {"id": "M-001", "label": "Member"},
        ]
        edges = [{"source_id": "CLM-001", "target_id": "M-001", "relation_type": "FILED_BY"}]
        features = [np.zeros(16, dtype=np.float32) for _ in nodes]
        edge_index = [[0], [1]]

        import numpy as np
        import torch
        from services.gnn_fraud.model import GraphSAGEModel
        model = GraphSAGEModel(16, 32, 1)
        scorer = GraphSAGEScorer(model, ModelCard.load("/tmp"))
        score, contrib = scorer.predict(nodes, edges, features, edge_index)
        assert 0.0 <= score <= 1.0
        assert "CLM-001" in contrib
        assert "M-001" in contrib

    def test_predict_without_torch_raises(self):
        if TORCH_AVAILABLE:
            pytest.skip("torch is available")
        with pytest.raises(RuntimeError, match="torch"):
            GraphSAGEScorer.from_checkpoint("/nonexistent")


class TestScoreDeterminism:
    @pytest.mark.skipif(not TORCH_AVAILABLE, reason="torch unavailable in sandbox")
    def test_score_determinism_on_fixture_graph(self):
        import numpy as np
        import torch
        from services.gnn_fraud.model import GraphSAGEModel, ModelCard

        torch.manual_seed(42)
        np.random.seed(42)
        model = GraphSAGEModel(16, 32, 1)
        scorer = GraphSAGEScorer(model, ModelCard.load("/tmp"))

        nodes = [
            {"id": "CLM-001", "label": "Claim"},
            {"id": "CLM-002", "label": "Claim"},
            {"id": "M-001", "label": "Member"},
        ]
        edges = [
            {"source_id": "CLM-001", "target_id": "M-001", "relation_type": "FILED_BY"},
            {"source_id": "CLM-002", "target_id": "M-001", "relation_type": "FILED_BY"},
        ]
        features = [np.zeros(16, dtype=np.float32) for _ in nodes]
        edge_index = [[0, 1], [2, 2]]

        score1, _ = scorer.predict(nodes, edges, features, edge_index)
        score2, _ = scorer.predict(nodes, edges, features, edge_index)
        assert score1 == pytest.approx(score2, abs=1e-6)

    def test_model_version_echoed(self):
        card = ModelCard(owner="W17-B", purpose="test", version="1.2.3", validation_ref="ref")
        assert card.version == "1.2.3"
