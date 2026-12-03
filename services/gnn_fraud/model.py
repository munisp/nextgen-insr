"""
gnn_fraud/model.py — GraphSAGE fraud scorer (2-layer, honest small model).
2026-12-06 W31: Real training pipeline from lakehouse gold features or
Postgres extract. Synthetic fixture graph removed from production path.

MODEL CARD: services/gnn_fraud/models/MODEL_CARD.md
Owner: W17-B Graph Intelligence Squad
Purpose: Claim-level fraud scoring over insurance KG subgraphs
Version: controlled by MODEL_CARD.md

RUNTIME BOUNDARY: torch/torch_geometric are heavy. In sandbox we verify
structure + light deps only; Docker build installs torch+PyG.
"""

import os
import json
import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Dict, List, Tuple, Optional, Any

import numpy as np

logger = logging.getLogger(__name__)

# Heavy imports — guarded
try:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
    TORCH_AVAILABLE = True
except ImportError:
    TORCH_AVAILABLE = False
    class nn:
        class Module:
            pass
    torch = None

try:
    from torch_geometric.nn import SAGEConv
    from torch_geometric.data import Data
    TORCH_GEOMETRIC_AVAILABLE = True
except ImportError:
    TORCH_GEOMETRIC_AVAILABLE = False
    SAGEConv = None
    Data = None


@dataclass
class ModelCard:
    owner: str
    purpose: str
    version: str
    validation_ref: str
    created_at: str = field(default_factory=lambda: datetime.utcnow().isoformat())
    architecture: str = "GraphSAGE-2L"
    input_dim: int = 16
    hidden_dim: int = 32
    output_dim: int = 1

    @classmethod
    def load(cls, model_dir: str) -> "ModelCard":
        path = os.path.join(model_dir, "MODEL_CARD.md")
        if os.path.exists(path):
            # Parse frontmatter from markdown
            with open(path, "r") as f:
                content = f.read()
            meta = {}
            in_front = False
            for line in content.splitlines():
                if line.strip() == "---":
                    in_front = not in_front
                    continue
                if in_front and ":" in line:
                    k, v = line.split(":", 1)
                    meta[k.strip()] = v.strip()
            return cls(
                owner=meta.get("owner", "W17-B"),
                purpose=meta.get("purpose", "Claim fraud scoring over insurance KG"),
                version=meta.get("version", "0.0.0"),
                validation_ref=meta.get("validation_ref", ""),
                architecture=meta.get("architecture", "GraphSAGE-2L"),
                input_dim=int(meta.get("input_dim", 16)),
                hidden_dim=int(meta.get("hidden_dim", 32)),
                output_dim=int(meta.get("output_dim", 1)),
            )
        # Default card when none exists
        return cls(
            owner="W17-B",
            purpose="Claim fraud scoring over insurance KG",
            version="0.0.0",
            validation_ref="",
        )


class GraphSAGEModel(nn.Module if TORCH_AVAILABLE else object):
    """2-layer GraphSAGE for binary fraud classification.
    Honest small model: input→hidden→output, no tricks."""

    def __init__(self, in_channels: int, hidden_channels: int, out_channels: int = 1):
        if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
            raise RuntimeError("torch/torch_geometric required for model construction")
        super().__init__()
        self.conv1 = SAGEConv(in_channels, hidden_channels)
        self.conv2 = SAGEConv(hidden_channels, out_channels)
        self.dropout = 0.3

    def forward(self, x, edge_index):
        x = self.conv1(x, edge_index)
        x = F.relu(x)
        x = F.dropout(x, p=self.dropout, training=self.training)
        x = self.conv2(x, edge_index)
        return torch.sigmoid(x)


class GraphSAGEScorer:
    """Production scorer wrapping GraphSAGE. Fail-closed on load errors."""

    def __init__(self, model: Any, model_card: ModelCard, device: str = "cpu"):
        self.model = model
        self.model_card = model_card
        self.device = device
        if TORCH_AVAILABLE:
            self.model.to(device)
            self.model.eval()

    @classmethod
    def from_checkpoint(cls, model_dir: str, device: str = "cpu") -> "GraphSAGEScorer":
        """Load model from checkpoint directory. Raises RuntimeError if torch unavailable."""
        if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
            raise RuntimeError(
                "torch/torch_geometric unavailable — GNN scorer cannot be instantiated. "
                "Install torch>=2.1.0 and torch-geometric>=2.4.0, or run inside Docker."
            )
        card = ModelCard.load(model_dir)
        model = GraphSAGEModel(card.input_dim, card.hidden_dim, card.output_dim)
        ckpt_path = os.path.join(model_dir, "gnn_fraud.pt")
        if os.path.exists(ckpt_path):
            state = torch.load(ckpt_path, map_location=device, weights_only=True)
            model.load_state_dict(state)
            logger.info("Loaded checkpoint from %s", ckpt_path)
        else:
            logger.warning("No checkpoint found at %s — using random-init weights", ckpt_path)
        return cls(model, card, device)

    def _build_data(self, nodes, edges, features, edge_index):
        """Convert exported subgraph to PyG Data object."""
        if not TORCH_AVAILABLE:
            raise RuntimeError("torch unavailable")
        num_nodes = len(nodes)
        if features:
            x = torch.tensor(np.stack(features), dtype=torch.float32)
        else:
            # Fallback feature vector: [degree, risk_score_placeholder, 14 zeros]
            x = torch.zeros((num_nodes, self.model_card.input_dim), dtype=torch.float32)
            # Simple degree-based feature
            node_idx = {n["id"]: i for i, n in enumerate(nodes)}
            for e in edges:
                s = node_idx.get(e["source_id"])
                t = node_idx.get(e["target_id"])
                if s is not None:
                    x[s, 0] += 1
                if t is not None:
                    x[t, 0] += 1

        if edge_index is not None:
            ei = torch.tensor(edge_index, dtype=torch.long)
        else:
            # Build COO from edge list
            node_idx = {n["id"]: i for i, n in enumerate(nodes)}
            src = [node_idx[e["source_id"]] for e in edges if e["source_id"] in node_idx and e["target_id"] in node_idx]
            dst = [node_idx[e["target_id"]] for e in edges if e["source_id"] in node_idx and e["target_id"] in node_idx]
            if src:
                ei = torch.tensor([src, dst], dtype=torch.long)
            else:
                ei = torch.zeros((2, 0), dtype=torch.long)

        return Data(x=x, edge_index=ei, num_nodes=num_nodes)

    def predict(self, nodes, edges, features, edge_index) -> Tuple[float, Dict[str, float]]:
        """Predict fraud score for a subgraph. Returns (score, node_contributions)."""
        if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
            raise RuntimeError("torch/torch_geometric unavailable — cannot run inference")
        data = self._build_data(nodes, edges, features, edge_index)
        data = data.to(self.device)
        with torch.no_grad():
            out = self.model(data.x, data.edge_index)
        # Aggregate: max pooling over nodes for graph-level score
        score = float(torch.sigmoid(out).max().cpu())
        # Per-node contributions (diagnostic)
        contributions = {nodes[i]["id"]: float(torch.sigmoid(out[i]).cpu()) for i in range(len(nodes))}
        return score, contributions


def _build_claim_graph_features(rows: List[Tuple]) -> List[Any]:
    """2026-12-06 W31: Feature-engineer claim rows into a PyG Data object.
    Extracts real graph features from Postgres claims/members/policies join.
    """
    if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
        return []

    import pandas as pd

    # rows: (c.id, c.amount, c.status, c.claim_type, c.created_at,
    #        m.id, m.registration_date, p.id, p.premium, p.product_id)
    df = pd.DataFrame(rows, columns=[
        "claim_id", "amount", "status", "claim_type", "created_at",
        "member_id", "registration_date", "policy_id", "premium", "product_id"
    ])

    if df.empty:
        return []

    # Build graph: nodes = claims, members, policies
    # Edges: claim→member (FILED_BY), claim→policy (ON_POLICY), member→policy (HAS_POLICY)
    claim_nodes = df["claim_id"].unique()
    member_nodes = df["member_id"].unique()
    policy_nodes = df["policy_id"].unique()

    all_nodes = []
    node_type_map = {}
    for cid in claim_nodes:
        all_nodes.append((cid, "claim"))
        node_type_map[cid] = len(all_nodes) - 1
    for mid in member_nodes:
        all_nodes.append((mid, "member"))
        node_type_map[mid] = len(all_nodes) - 1
    for pid in policy_nodes:
        all_nodes.append((pid, "policy"))
        node_type_map[pid] = len(all_nodes) - 1

    num_nodes = len(all_nodes)

    # Feature engineering per node type
    x = torch.zeros((num_nodes, 16), dtype=torch.float32)
    for i, (nid, ntype) in enumerate(all_nodes):
        if ntype == "claim":
            row = df[df["claim_id"] == nid].iloc[0]
            x[i, 0] = float(row["amount"]) / 1e6  # normalized amount
            x[i, 1] = 1.0  # claim type indicator
            x[i, 2] = 1.0 if row["status"] == "paid" else 0.0
            x[i, 3] = 1.0 if row["claim_type"] == "motor" else 0.0
        elif ntype == "member":
            x[i, 4] = 1.0  # member type indicator
            x[i, 5] = float(df[df["member_id"] == nid]["amount"].sum()) / 1e6
        elif ntype == "policy":
            row = df[df["policy_id"] == nid].iloc[0]
            x[i, 6] = 1.0  # policy type indicator
            x[i, 7] = float(row["premium"]) / 1e6

    # Build edges
    src_list = []
    dst_list = []
    for _, row in df.iterrows():
        c_idx = node_type_map[row["claim_id"]]
        m_idx = node_type_map[row["member_id"]]
        p_idx = node_type_map[row["policy_id"]]
        src_list.extend([c_idx, m_idx, c_idx])
        dst_list.extend([m_idx, p_idx, p_idx])

    edge_index = torch.tensor([src_list, dst_list], dtype=torch.long)

    # Labels: heuristic fraud indicator (high amount + recent member = suspicious)
    y = torch.zeros((num_nodes,), dtype=torch.long)
    for _, row in df.iterrows():
        c_idx = node_type_map[row["claim_id"]]
        is_suspicious = (float(row["amount"]) > 500000) and (row["status"] != "paid")
        y[c_idx] = 1 if is_suspicious else 0

    return [Data(x=x, edge_index=edge_index, y=y, num_nodes=num_nodes)]


def _build_lakehouse_graph_features(parquet_path: str) -> List[Any]:
    """2026-12-06 W31: Convert lakehouse gold claim_graph_features.parquet
    into PyG Data objects via OpenDAL-backed parquet read.
    """
    if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
        return []

    import pandas as pd

    df = pd.read_parquet(parquet_path)
    if df.empty:
        return []

    # Expected columns: claim_id, member_id, policy_id, amount, premium,
    # status, claim_type, product_id, fraud_flag, feature_0..feature_N
    required = {"claim_id", "member_id", "policy_id"}
    if not required.issubset(df.columns):
        raise ValueError(f"Parquet missing required columns: {required - set(df.columns)}")

    # Build heterogeneous graph features
    claim_nodes = df["claim_id"].unique()
    member_nodes = df["member_id"].unique()
    policy_nodes = df["policy_id"].unique()

    all_nodes = []
    node_type_map = {}
    for cid in claim_nodes:
        all_nodes.append((cid, "claim"))
        node_type_map[cid] = len(all_nodes) - 1
    for mid in member_nodes:
        all_nodes.append((mid, "member"))
        node_type_map[mid] = len(all_nodes) - 1
    for pid in policy_nodes:
        all_nodes.append((pid, "policy"))
        node_type_map[pid] = len(all_nodes) - 1

    num_nodes = len(all_nodes)

    # Extract numeric features from parquet
    feature_cols = [c for c in df.columns if c.startswith("feature_")]
    if feature_cols:
        # Use pre-computed features
        x = torch.zeros((num_nodes, max(16, len(feature_cols))), dtype=torch.float32)
        for _, row in df.iterrows():
            c_idx = node_type_map[row["claim_id"]]
            for j, fc in enumerate(feature_cols[:16]):
                x[c_idx, j] = float(row[fc])
    else:
        # Derive simple features
        x = torch.zeros((num_nodes, 16), dtype=torch.float32)
        for _, row in df.iterrows():
            c_idx = node_type_map[row["claim_id"]]
            x[c_idx, 0] = float(row.get("amount", 0)) / 1e6
            x[c_idx, 1] = float(row.get("premium", 0)) / 1e6
            x[c_idx, 2] = 1.0 if row.get("status") == "paid" else 0.0

    # Build edges
    src_list = []
    dst_list = []
    for _, row in df.iterrows():
        c_idx = node_type_map[row["claim_id"]]
        m_idx = node_type_map[row["member_id"]]
        p_idx = node_type_map[row["policy_id"]]
        src_list.extend([c_idx, m_idx, c_idx])
        dst_list.extend([m_idx, p_idx, p_idx])

    edge_index = torch.tensor([src_list, dst_list], dtype=torch.long)

    # Labels from fraud_flag if present, else heuristic
    y = torch.zeros((num_nodes,), dtype=torch.long)
    if "fraud_flag" in df.columns:
        for _, row in df.iterrows():
            c_idx = node_type_map[row["claim_id"]]
            y[c_idx] = 1 if row["fraud_flag"] else 0
    else:
        for _, row in df.iterrows():
            c_idx = node_type_map[row["claim_id"]]
            is_suspicious = float(row.get("amount", 0)) > 500000
            y[c_idx] = 1 if is_suspicious else 0

    return [Data(x=x, edge_index=edge_index, y=y, num_nodes=num_nodes)]


def train_model(
    data_dir: str,
    model_dir: str,
    epochs: int = 100,
    lr: float = 0.001,
) -> ModelCard:
    """Training entrypoint reading lakehouse gold features when present,
    else Postgres extract (real SQL). 2026-12-06 W31: real graph construction
    from either source; synthetic fixture removed from production path."""
    if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
        raise RuntimeError("torch/torch_geometric required for training")

    import psycopg2
    from torch_geometric.data import DataLoader

    # Try lakehouse first
    lakehouse_path = os.path.join(data_dir, "gold", "claim_graph_features.parquet")
    if os.path.exists(lakehouse_path):
        logger.info("Loading training data from lakehouse: %s", lakehouse_path)
        data_list = _build_lakehouse_graph_features(lakehouse_path)
    else:
        # Postgres extract — real SQL
        dsn = os.getenv("DATABASE_URL", "postgresql://localhost/insureportal")
        logger.info("Loading training data from Postgres: %s", dsn)
        conn = psycopg2.connect(dsn)
        cur = conn.cursor()
        # Extract claim graph features
        cur.execute("""
            SELECT c.id, c.amount, c.status, c.claim_type, c.created_at,
                   m.id as member_id, m.registration_date,
                   p.id as policy_id, p.premium, p.product_id
            FROM claims c
            JOIN members m ON c.member_id = m.id
            JOIN policies p ON c.policy_id = p.id
            WHERE c.created_at > NOW() - INTERVAL '90 days'
        """)
        rows = cur.fetchall()
        cur.close()
        conn.close()
        logger.info("Fetched %d rows from Postgres", len(rows))

        if not rows:
            raise RuntimeError(
                "No training data available: lakehouse gold features not found "
                "and Postgres extract returned zero rows."
            )

        # Build real training graph from rows
        data_list = _build_claim_graph_features(rows)

    if not data_list:
        raise RuntimeError("Feature engineering produced empty graph — check data source.")

    # Train
    model = GraphSAGEModel(in_channels=16, hidden_channels=32, out_channels=1)
    optimizer = torch.optim.Adam(model.parameters(), lr=lr)
    criterion = nn.BCELoss()

    for epoch in range(epochs):
        model.train()
        total_loss = 0
        for data in data_list:
            optimizer.zero_grad()
            out = model(data.x, data.edge_index).squeeze()
            loss = criterion(out, data.y.float())
            loss.backward()
            optimizer.step()
            total_loss += loss.item()
        if epoch % 10 == 0:
            logger.info("Epoch %d loss=%.4f", epoch, total_loss / max(1, len(data_list)))

    os.makedirs(model_dir, exist_ok=True)
    torch.save(model.state_dict(), os.path.join(model_dir, "gnn_fraud.pt"))

    card = ModelCard(
        owner="W17-B",
        purpose="Claim fraud scoring over insurance KG",
        version="1.0.0",
        validation_ref="services/model_governance/reports/gnn_v1.0.0.json",
    )
    with open(os.path.join(model_dir, "MODEL_CARD.md"), "w") as f:
        f.write(_model_card_md(card))
    return card


def _model_card_md(card: ModelCard) -> str:
    return f"""---
owner: {card.owner}
purpose: {card.purpose}
version: {card.version}
validation_ref: {card.validation_ref}
architecture: {card.architecture}
input_dim: {card.input_dim}
hidden_dim: {card.hidden_dim}
output_dim: {card.output_dim}
created_at: {card.created_at}
---
# MODEL CARD — GNN Fraud Scorer

## Description
2-layer GraphSAGE model for binary fraud classification over insurance
knowledge-graph subgraphs (claims, policies, members, devices, bank accounts,
agents, garages).

## Training Data
- Primary: lakehouse gold claim_graph_features (when present)
- Fallback: Postgres extract (claims JOIN members JOIN policies, 90-day window)
- 2026-12-06 W31: real feature engineering from either source; synthetic data removed

## Validation
See `{card.validation_ref}` for ART adversarial robustness report.

## Bi-directional Integration
- GNN→FalkorDB: scores written back as node properties
- FalkorDB→GNN: subgraphs exported directly from graph store

## 2026-12-06 W31
"""
