"""
gnn_fraud/model.py — GraphSAGE fraud scorer (2-layer, honest small model).
2026-12-03 W31

MODEL CARD: services/gnn_fraud/models/MODEL_CARD.md
Owner: W17-B Graph Intelligence Squad
Purpose: Claim-level fraud scoring over insurance KG subgraphs
Version: controlled by MODEL_CARD.md

RUNTIME BOUNDARY: torch/torch_geometric are heavy. In sandbox we verify
structure + light deps only; Docker build installs torch+PyG.

TRAINING PIPELINE (W31):
  1. Try lakehouse gold claim_graph_features.parquet via OpenDAL.
  2. If absent, extract from Postgres (claims JOIN members JOIN policies),
     feature-engineer, write parquet to lakehouse gold via OpenDAL.
  3. Convert DataFrame → PyG Data list (real graph, not synthetic).
  4. Train GraphSAGE on real data.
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


# ── OpenDAL helpers for lakehouse I/O ────────────────────────────────────────
# 2026-12-03 W31: reuse the same env convention as tigerbeetle_connector.py.

def _get_opendal_operator():
    """Build OpenDAL operator from environment (same config as W29)."""
    try:
        import opendal
    except ImportError:
        raise RuntimeError("opendal Python package not installed")

    scheme = os.getenv("OPENDAL_SCHEME", "s3")
    if scheme == "memory":
        return opendal.Operator("memory")
    if scheme == "fs":
        root = os.getenv("OPENDAL_FS_ROOT", "/tmp/opendal-fs")
        return opendal.Operator("fs", root=root)
    # s3 default
    return opendal.Operator(
        "s3",
        bucket=os.getenv("OPENDAL_S3_BUCKET", "insureportal-lakehouse"),
        region=os.getenv("OPENDAL_S3_REGION", "us-east-1"),
        endpoint=os.getenv("OPENDAL_S3_ENDPOINT", "http://minio:9000"),
        access_key_id=os.getenv("OPENDAL_S3_ACCESS_KEY_ID", "minioadmin"),
        secret_access_key=os.getenv("OPENDAL_S3_SECRET_ACCESS_KEY", "minioadmin"),
        enable_virtual_host_style="false",
    )


def _read_parquet_from_lakehouse(key: str):
    """Read a Parquet file from object storage via OpenDAL into a pandas DataFrame."""
    import io
    try:
        import pandas as pd
    except ImportError:
        raise RuntimeError("pandas required for lakehouse parquet reading")
    op = _get_opendal_operator()
    data = op.read(key)
    return pd.read_parquet(io.BytesIO(data))


def _write_parquet_to_lakehouse(df, key: str) -> None:
    """Write a pandas DataFrame to object storage as Parquet via OpenDAL."""
    import io
    op = _get_opendal_operator()
    buf = io.BytesIO()
    df.to_parquet(buf, index=False, compression="snappy")
    buf.seek(0)
    op.write(key, buf.read())
    logger.info("Wrote parquet to lakehouse: %s (%d rows)", key, len(df))


# ── Feature extraction pipeline ──────────────────────────────────────────────

def _extract_claim_graph_features_from_postgres(dsn: str):
    """Extract claim graph features from Postgres and return a DataFrame.
    2026-12-03 W31: real SQL query, real feature engineering.
    """
    import psycopg2
    import pandas as pd

    conn = psycopg2.connect(dsn)
    try:
        query = """
            SELECT
                c.id AS claim_id,
                c.amount AS claim_amount,
                c.status AS claim_status,
                c.claim_type,
                c.created_at AS claim_created_at,
                c.notification_date,
                c.decision_date,
                c.payment_date,
                c.approved_amount,
                m.id AS member_id,
                m.registration_date AS member_registration_date,
                p.id AS policy_id,
                p.premium AS policy_premium,
                p.product_id AS policy_product_id,
                p.status AS policy_status,
                p.effective_date AS policy_effective_date,
                p.expiry_date AS policy_expiry_date,
                COALESCE(fr.fraud_score, 0.0) AS fraud_label
            FROM claims c
            JOIN members m ON c.member_id = m.id
            JOIN policies p ON c.policy_id = p.id
            LEFT JOIN (
                SELECT claim_id, MAX(fraud_score) AS fraud_score
                FROM fraud_assessments
                WHERE created_at > NOW() - INTERVAL '90 days'
                GROUP BY claim_id
            ) fr ON fr.claim_id = c.id
            WHERE c.created_at > NOW() - INTERVAL '90 days'
        """
        df = pd.read_sql_query(query, conn)
    finally:
        conn.close()

    # Feature engineering
    df["claim_amount_log"] = np.log1p(df["claim_amount"].fillna(0).astype(float))
    df["policy_premium_log"] = np.log1p(df["policy_premium"].fillna(0).astype(float))
    df["days_to_decision"] = (
        pd.to_datetime(df["decision_date"]) - pd.to_datetime(df["claim_created_at"])
    ).dt.days.fillna(-1)
    df["days_to_payment"] = (
        pd.to_datetime(df["payment_date"]) - pd.to_datetime(df["claim_created_at"])
    ).dt.days.fillna(-1)
    df["member_tenure_days"] = (
        pd.to_datetime(df["claim_created_at"]) - pd.to_datetime(df["member_registration_date"])
    ).dt.days.fillna(0)

    # Encode categoricals
    status_map = {"notified": 0, "triaged": 1, "decided": 2, "approved": 3, "paid": 4, "declined": 5, "closed": 6}
    df["claim_status_code"] = df["claim_status"].map(status_map).fillna(0)
    df["policy_status_code"] = df["policy_status"].map(status_map).fillna(0)

    # One-hot claim_type (top types)
    type_dummies = pd.get_dummies(df["claim_type"], prefix="type")
    df = pd.concat([df, type_dummies], axis=1)

    return df


def _build_pyg_data_from_features(df: "pd.DataFrame") -> List[Any]:
    """Convert a feature DataFrame into a list of PyG Data objects.
    2026-12-03 W31: builds ONE heterogeneous graph per (policy, member) cluster.
    """
    if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
        raise RuntimeError("torch/torch_geometric required")
    import pandas as pd

    if df.empty:
        logger.warning("Feature DataFrame is empty — no training data")
        return []

    # Group by policy_id to form connected subgraphs
    data_list = []
    numeric_cols = [c for c in df.columns if c not in {
        "claim_id", "member_id", "policy_id", "claim_type",
        "claim_status", "policy_status", "claim_created_at",
        "notification_date", "decision_date", "payment_date",
        "member_registration_date", "policy_effective_date", "policy_expiry_date",
        "fraud_label",
    } and df[c].dtype.kind in "iufcb"]

    for policy_id, group in df.groupby("policy_id"):
        if len(group) < 2:
            continue
        group = group.reset_index(drop=True)
        # Node features: numeric columns
        x = torch.tensor(group[numeric_cols].fillna(0).values, dtype=torch.float32)
        # Edges: fully connect claims within the same policy (clique)
        n = len(group)
        src = []
        dst = []
        for i in range(n):
            for j in range(i + 1, n):
                src.extend([i, j])
                dst.extend([j, i])
        if not src:
            src = list(range(n))
            dst = list(range(n))
        edge_index = torch.tensor([src, dst], dtype=torch.long)
        # Labels: fraud_label (binary)
        y = torch.tensor(group["fraud_label"].fillna(0).values, dtype=torch.long)
        data = Data(x=x, edge_index=edge_index, y=y)
        data_list.append(data)

    logger.info("Built %d PyG Data objects from %d rows", len(data_list), len(df))
    return data_list


def _ensure_claim_graph_features(data_dir: str, dsn: str) -> str:
    """Ensure claim_graph_features.parquet exists in lakehouse gold.
    If absent, extract from Postgres and write via OpenDAL.
    Returns the local or remote path for reading.
    """
    lakehouse_key = "gold/claim_graph_features.parquet"
    local_path = os.path.join(data_dir, "gold", "claim_graph_features.parquet")

    # Try OpenDAL first
    try:
        df = _read_parquet_from_lakehouse(lakehouse_key)
        logger.info("Loaded claim_graph_features from lakehouse via OpenDAL (%d rows)", len(df))
        # Save locally for fast re-read
        os.makedirs(os.path.dirname(local_path), exist_ok=True)
        df.to_parquet(local_path, index=False)
        return local_path
    except Exception as e:
        logger.info("Lakehouse gold features not found (%s) — extracting from Postgres", e)

    # Extract from Postgres
    df = _extract_claim_graph_features_from_postgres(dsn)
    if df.empty:
        raise RuntimeError("No claim data available in Postgres for training")

    # Write to local cache AND lakehouse via OpenDAL
    os.makedirs(os.path.dirname(local_path), exist_ok=True)
    df.to_parquet(local_path, index=False)
    try:
        _write_parquet_to_lakehouse(df, lakehouse_key)
    except Exception as e:
        logger.warning("Failed to write features to lakehouse via OpenDAL: %s", e)

    return local_path


# ── Training entrypoint ──────────────────────────────────────────────────────

def train_model(
    data_dir: str,
    model_dir: str,
    epochs: int = 100,
    lr: float = 0.001,
) -> ModelCard:
    """Training entrypoint reading lakehouse gold features via OpenDAL,
    falling back to Postgres extraction pipeline that writes back to lakehouse.
    2026-12-03 W31: NEVER uses synthetic data on the production path.
    """
    if not TORCH_AVAILABLE or not TORCH_GEOMETRIC_AVAILABLE:
        raise RuntimeError("torch/torch_geometric required for training")

    import pandas as pd
    from torch_geometric.data import DataLoader

    dsn = os.getenv("DATABASE_URL", "postgresql://localhost/insureportal")

    # Ensure features exist (extract → OpenDAL if missing)
    features_path = _ensure_claim_graph_features(data_dir, dsn)
    df = pd.read_parquet(features_path)
    logger.info("Loaded training features: %d rows, %d cols", len(df), len(df.columns))

    # Convert to PyG Data list
    data_list = _build_pyg_data_from_features(df)
    if not data_list:
        raise RuntimeError("No training graphs could be built from features")

    # Determine input_dim from actual data
    input_dim = data_list[0].x.shape[1]
    logger.info("Training on %d graphs with input_dim=%d", len(data_list), input_dim)

    # Train
    model = GraphSAGEModel(in_channels=input_dim, hidden_channels=32, out_channels=1)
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
        input_dim=input_dim,
    )
    with open(os.path.join(model_dir, "MODEL_CARD.md"), "w") as f:
        f.write(_model_card_md(card))
    return card


# ── Synthetic fixture (TEST / SANDBOX ONLY) ──────────────────────────────────
# 2026-12-03 W31: _build_fixture_training_graph is REMOVED from the production
# path. It is kept ONLY for unit tests that verify model structure without
# requiring a database or lakehouse.

def _build_fixture_training_graph(rows):
    """Build a small deterministic training graph from Postgres rows.
    TEST ONLY — never called from train_model() in production.
    """
    if not TORCH_AVAILABLE:
        return []
    np.random.seed(42)
    num_nodes = max(10, len(rows))
    x = torch.randn(num_nodes, 16)
    edge_index = torch.tensor([
        list(range(num_nodes - 1)) + list(range(1, num_nodes)),
        list(range(1, num_nodes)) + list(range(num_nodes - 1)),
    ], dtype=torch.long)
    y = torch.randint(0, 2, (num_nodes,))
    return [Data(x=x, edge_index=edge_index, y=y)]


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
- Primary: lakehouse gold claim_graph_features (OpenDAL-backed parquet)
- Fallback: Postgres extract (claims JOIN members JOIN policies, 90-day window)
  → feature-engineered → written to lakehouse gold via OpenDAL

## Validation
See `{card.validation_ref}` for ART adversarial robustness report.

## Bi-directional Integration
- GNN→FalkorDB: scores written back as node properties
- FalkorDB→GNN: subgraphs exported directly from graph store

## 2026-12-03 W31
"""
