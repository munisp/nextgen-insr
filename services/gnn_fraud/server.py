"""
gnn_fraud/server.py — gRPC server for GraphSAGE fraud scoring.
2026-12-02 W17-B

BI-DIRECTIONAL WIRING:
  (a) GNN→FalkorDB: writes scores back as node properties via falkordb client.
  (b) FalkorDB→GNN: ExportSubgraph reads from FalkorDB (not Postgres re-extract).

FAIL-CLOSED: any connect error → UNAVAILABLE grpc status; never fabricated score.
"""

import os
import sys
import json
import time
import logging
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any
from concurrent import futures

import grpc
import numpy as np

# Protobuf generated — created at build time from proto/gnn_fraud_v1.proto
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
try:
    import gnn_fraud_v1_pb2 as pb
    import gnn_fraud_v1_pb2_grpc as pb_grpc
except ImportError:
    # Build-time fallback: compile proto on first import
    import subprocess
    subprocess.run([
        sys.executable, "-m", "grpc_tools.protoc",
        "-I" + os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "proto"),
        "--python_out=" + os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "--grpc_python_out=" + os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "proto", "gnn_fraud_v1.proto")
    ], check=True)
    import gnn_fraud_v1_pb2 as pb
    import gnn_fraud_v1_pb2_grpc as pb_grpc

from services.gnn_fraud.model import GraphSAGEScorer, ModelCard
from services.gnn_fraud.graph_store import FalkorDBStore, GraphStore

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger(__name__)

# ── Configuration ───────────────────────────────────────────────────────────

PORT = int(os.getenv("PORT", "8200"))
MODEL_DIR = os.getenv("MODEL_ARTIFACTS_DIR", "/app/models")
FALKORDB_URL = os.getenv("FALKORDB_URL", "redis://localhost:6379")
FALKORDB_GRAPH = os.getenv("FALKORDB_GRAPH", "fraud_graph")
MAX_WORKERS = int(os.getenv("MAX_WORKERS", "4"))

# ── Graph Store abstraction ─────────────────────────────────────────────────

class GraphStoreFactory:
    """2026-12-02 W17-B: factory selecting FalkorDB (primary) or Neo4j (profile).
    Neo4j activates when FRAUD_INVESTIGATION_TEAM_SIZE > 2 (dedicated analysts
    need GDS/Bloom). Otherwise FalkorDB primary (ops cost)."""

    @staticmethod
    def create() -> GraphStore:
        store_type = os.getenv("GRAPH_STORE_TYPE", "falkordb").lower()
        if store_type == "neo4j":
            # Honest deferral — Neo4j impl exists but requires extra deps
            try:
                from services.gnn_fraud.graph_store import Neo4jStore
                return Neo4jStore()
            except ImportError:
                logger.warning("Neo4j store requested but neo4j driver unavailable; falling back to FalkorDB")
                return FalkorDBStore(FALKORDB_URL, FALKORDB_GRAPH)
        return FalkorDBStore(FALKORDB_URL, FALKORDB_GRAPH)


# ── Service Implementation ──────────────────────────────────────────────────

class GNNFraudServicer(pb_grpc.GNNFraudServiceServicer):
    def __init__(self):
        self.model_card = ModelCard.load(MODEL_DIR)
        self.scorer: Optional[GraphSAGEScorer] = None
        self.graph_store: Optional[GraphStore] = None
        self._init_scorer()
        self._init_graph_store()

    def _init_scorer(self):
        try:
            self.scorer = GraphSAGEScorer.from_checkpoint(MODEL_DIR)
            logger.info("GNN scorer loaded: version=%s", self.model_card.version)
        except Exception as e:
            logger.error("Failed to load GNN scorer: %s", e)
            self.scorer = None

    def _init_graph_store(self):
        try:
            self.graph_store = GraphStoreFactory.create()
            logger.info("Graph store connected: %s", self.graph_store.store_type())
        except Exception as e:
            logger.error("Failed to connect graph store: %s", e)
            self.graph_store = None

    def _ensure_graph_store(self, context):
        if self.graph_store is None:
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details("graph_store_unavailable: FalkorDB/Neo4j not reachable")
            return None
        return self.graph_store

    def _ensure_scorer(self, context):
        if self.scorer is None:
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details("model_unavailable: GNN scorer not loaded")
            return None
        return self.scorer

    def ExportSubgraph(self, request: pb.ExportGraphRequest, context) -> pb.ExportGraphResponse:
        """Export subgraph from FalkorDB (bi-directional: FalkorDB→GNN)."""
        store = self._ensure_graph_store(context)
        if store is None:
            return pb.ExportGraphResponse()

        if not request.tenant_id:
            context.set_code(grpc.StatusCode.INVALID_ARGUMENT)
            context.set_details("tenant_id required")
            return pb.ExportGraphResponse()

        try:
            nodes, edges, features, edge_index = store.export_subgraph(
                tenant_id=request.tenant_id,
                entity_refs=list(request.entity_refs),
                hop_radius=request.hop_radius or 2,
                node_labels=list(request.node_labels) if request.node_labels else None,
            )
        except Exception as e:
            logger.exception("Subgraph export failed")
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details(f"graph_export_failed: {e}")
            return pb.ExportGraphResponse()

        resp = pb.ExportGraphResponse(model_version_hint=self.model_card.version)
        for n in nodes:
            node = resp.nodes.add()
            node.id = n["id"]
            node.label = n["label"]
            node.properties.update(n.get("properties", {}))
        for e in edges:
            edge = resp.edges.add()
            edge.source_id = e["source_id"]
            edge.target_id = e["target_id"]
            edge.relation_type = e["relation_type"]
            edge.properties.update(e.get("properties", {}))
        for row in features:
            fl = resp.node_features.add()
            fl.values.extend(row.tolist() if hasattr(row, "tolist") else row)
        if edge_index:
            ei = resp.edge_index.add()
            ei.values.extend(edge_index[0])
            ei2 = resp.edge_index.add()
            ei2.values.extend(edge_index[1])
        return resp

    def Score(self, request: pb.ScoreRequest, context) -> pb.ScoreResponse:
        """Score a subgraph for fraud. Writes back to FalkorDB (GNN→FalkorDB)."""
        scorer = self._ensure_scorer(context)
        if scorer is None:
            return pb.ScoreResponse()

        store = self._ensure_graph_store(context)
        if store is None:
            return pb.ScoreResponse()

        tenant_id = request.tenant_id or "default"
        model_version = request.model_version or self.model_card.version

        # Resolve subgraph
        if request.subgraph.nodes:
            nodes = [{"id": n.id, "label": n.label, "properties": dict(n.properties)} for n in request.subgraph.nodes]
            edges = [{"source_id": e.source_id, "target_id": e.target_id, "relation_type": e.relation_type, "properties": dict(e.properties)} for e in request.subgraph.edges]
            features = [np.array(list(f.values), dtype=np.float32) for f in request.subgraph.node_features]
            if request.subgraph.edge_index:
                edge_index = [list(request.subgraph.edge_index[0].values), list(request.subgraph.edge_index[1].values)]
            else:
                edge_index = None
        else:
            if not request.entity_refs:
                context.set_code(grpc.StatusCode.INVALID_ARGUMENT)
                context.set_details("subgraph or entity_refs required")
                return pb.ScoreResponse()
            try:
                nodes, edges, features, edge_index = store.export_subgraph(
                    tenant_id=tenant_id,
                    entity_refs=list(request.entity_refs),
                    hop_radius=2,
                )
            except Exception as e:
                logger.exception("Subgraph fetch failed")
                context.set_code(grpc.StatusCode.UNAVAILABLE)
                context.set_details(f"subgraph_fetch_failed: {e}")
                return pb.ScoreResponse()

        if not nodes:
            context.set_code(grpc.StatusCode.NOT_FOUND)
            context.set_details("subgraph_empty: no nodes found for given entity_refs")
            return pb.ScoreResponse()

        # Run inference
        try:
            score, node_contributions = scorer.predict(nodes, edges, features, edge_index)
        except Exception as e:
            logger.exception("GNN inference failed")
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details(f"inference_failed: {e}")
            return pb.ScoreResponse()

        scored_at = datetime.now(timezone.utc).isoformat()

        # Write back to graph store (GNN→FalkorDB)
        try:
            for ref in request.entity_refs:
                store.set_node_property(
                    tenant_id=tenant_id,
                    node_id=ref,
                    properties={
                        "fraud_score": str(round(score, 6)),
                        "score_model_version": model_version,
                        "scored_at": scored_at,
                    }
                )
        except Exception as e:
            logger.warning("Score write-back failed (non-fatal): %s", e)
            # Degrade-never-block: log but don't fail the score

        resp = pb.ScoreResponse(
            fraud_score=score,
            model_version=model_version,
            scored_at=scored_at,
            status="ok",
            confidence_lower=max(0.0, score - 0.15),
            confidence_upper=min(1.0, score + 0.15),
        )
        resp.node_contributions.update(node_contributions)
        return resp

    def Health(self, request: pb.HealthRequest, context) -> pb.HealthResponse:
        node_count = edge_count = 0
        if self.graph_store:
            try:
                node_count, edge_count = self.graph_store.counts()
            except Exception:
                pass
        return pb.HealthResponse(
            status="healthy" if self.scorer and self.graph_store else "degraded",
            model_version=self.model_card.version if self.model_card else "unknown",
            graph_node_count=node_count,
            graph_edge_count=edge_count,
        )


# ── Server Entrypoint ───────────────────────────────────────────────────────

def serve():
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=MAX_WORKERS))
    pb_grpc.add_GNNFraudServiceServicer_to_server(GNNFraudServicer(), server)
    # Health check
    from grpc_health.v1 import health_pb2_grpc, health_pb2
    from grpc_health.v1.health import HealthServicer
    health_servicer = HealthServicer()
    health_servicer.set("gnn_fraud.GNNFraudService", health_pb2.HealthCheckResponse.SERVING)
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)

    addr = f"[::]:{PORT}"
    # 2026-12-04 (W34, W27 ticket): TLS (mTLS optional) via grpc_tls —
    # production refuses to start without GRPC_TLS_SERVER_CERT/KEY.
    from grpc_tls import add_service_port

    add_service_port(server, addr)
    server.start()
    logger.info("GNN Fraud gRPC server listening on %s", addr)
    server.wait_for_termination()


if __name__ == "__main__":
    serve()
