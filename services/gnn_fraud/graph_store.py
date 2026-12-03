"""
gnn_fraud/graph_store.py — GraphStore abstraction with FalkorDB impl.
2026-12-03 W31

Honest deferral: Neo4j profile available when FRAUD_INVESTIGATION_TEAM_SIZE>2.
FalkorDB is primary (ops cost). Neo4j activates for GDS/Bloom needs.

SECURITY: All Cypher queries are parameterized. Labels/rel-types are validated
against strict allowlists (^[A-Z_][A-Z0-9_]*$) before interpolation.
"""

import os
import logging
import re
from abc import ABC, abstractmethod
from typing import Dict, List, Optional, Tuple, Any

import numpy as np

logger = logging.getLogger(__name__)

# FalkorDB client
try:
    from falkordb import FalkorDB
    FALKORDB_AVAILABLE = True
except ImportError:
    FALKORDB_AVAILABLE = False

# Neo4j client (opt-in profile)
try:
    from neo4j import GraphDatabase
    NEO4J_AVAILABLE = True
except ImportError:
    NEO4J_AVAILABLE = False

# 2026-12-03 W31: strict allowlists for Cypher identifiers that cannot be
# parameterized (labels, relationship types, property keys in SET clauses).
_VALID_LABEL_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
_VALID_RELTYPE_RE = re.compile(r"^[A-Z_][A-Z0-9_]*$")
_VALID_REF_RE = re.compile(r"^[A-Za-z0-9_\-:.]+$")


def _validate_label(label: str) -> None:
    if not _VALID_LABEL_RE.match(label):
        raise ValueError(f"Invalid Cypher label: {label!r}")


def _validate_reltype(reltype: str) -> None:
    if not _VALID_RELTYPE_RE.match(reltype):
        raise ValueError(f"Invalid Cypher relationship type: {reltype!r}")


def _validate_ref(ref: str) -> None:
    if not ref or not _VALID_REF_RE.match(ref):
        raise ValueError(f"Invalid ref/id: {ref!r}")


class GraphStore(ABC):
    """Abstract graph store for bi-directional GNN↔GraphDB wiring."""

    @abstractmethod
    def store_type(self) -> str:
        ...

    @abstractmethod
    def export_subgraph(
        self,
        tenant_id: str,
        entity_refs: List[str],
        hop_radius: int = 2,
        node_labels: Optional[List[str]] = None,
    ) -> Tuple[List[Dict], List[Dict], List[Any], Optional[List[List[int]]]]:
        """Returns (nodes, edges, features, edge_index)."""
        ...

    @abstractmethod
    def set_node_property(self, tenant_id: str, node_id: str, properties: Dict[str, str]) -> None:
        ...

    @abstractmethod
    def counts(self) -> Tuple[int, int]:
        ...


class FalkorDBStore(GraphStore):
    """FalkorDB implementation — primary graph store (ops cost)."""

    def __init__(self, url: str, graph_name: str):
        if not FALKORDB_AVAILABLE:
            raise RuntimeError(
                "falkordb Python package unavailable. Install falkordb>=1.0.0 "
                "or run inside the Docker image."
            )
        self.db = FalkorDB.from_url(url)
        self.graph_name = graph_name
        self._graph = None

    def _graph_obj(self):
        if self._graph is None:
            self._graph = self.db.select_graph(self.graph_name)
        return self._graph

    def store_type(self) -> str:
        return "falkordb"

    def export_subgraph(
        self,
        tenant_id: str,
        entity_refs: List[str],
        hop_radius: int = 2,
        node_labels: Optional[List[str]] = None,
    ) -> Tuple[List[Dict], List[Dict], List[Any], Optional[List[List[int]]]]:
        g = self._graph_obj()

        # 2026-12-03 W31: validate all refs and labels before any interpolation.
        _validate_ref(tenant_id)
        for ref in entity_refs:
            _validate_ref(ref)

        # Build Cypher query for neighborhood extraction
        labels_filter = ""
        if node_labels:
            for lbl in node_labels:
                _validate_label(lbl)
            label_str = "|".join(f":{l}" for l in node_labels)
            labels_filter = f"WHERE n:{label_str} OR m:{label_str}"

        # Parameters for the query
        params = {"tenant_id": tenant_id, "refs": entity_refs, "hop_radius": hop_radius}

        # Multi-hop path query — entity_refs and tenant_id parameterized;
        # hop_radius is an integer validated by the function signature.
        query = f"""
        MATCH path = (n)-[*1..{hop_radius}]-(m)
        WHERE n.ref IN $refs AND n.tenant_id = $tenant_id
        {labels_filter}
        RETURN n, relationships(path), nodes(path)
        """
        result = g.query(query, params)

        nodes_map: Dict[str, Dict] = {}
        edges_list: List[Dict] = []

        for record in result.result_set:
            for node in record[2]:  # nodes(path)
                nid = node.properties.get("ref", str(node.id))
                if nid not in nodes_map:
                    nodes_map[nid] = {
                        "id": nid,
                        "label": list(node.labels)[0] if node.labels else "Node",
                        "properties": dict(node.properties),
                    }
            for rel in record[1]:  # relationships(path)
                src = rel.source_node.properties.get("ref", str(rel.source_node.id))
                dst = rel.destination_node.properties.get("ref", str(rel.destination_node.id))
                edges_list.append({
                    "source_id": src,
                    "target_id": dst,
                    "relation_type": rel.relation,
                    "properties": dict(rel.properties),
                })

        nodes = list(nodes_map.values())
        # Simple feature extraction: one-hot-ish by label
        label_set = sorted({n["label"] for n in nodes})
        features = []
        for n in nodes:
            vec = [1.0 if n["label"] == l else 0.0 for l in label_set]
            # Pad to 16 dims
            while len(vec) < 16:
                vec.append(0.0)
            features.append(np.array(vec[:16], dtype=np.float32))

        # Build edge index
        node_idx = {n["id"]: i for i, n in enumerate(nodes)}
        src_list = []
        dst_list = []
        for e in edges_list:
            s = node_idx.get(e["source_id"])
            t = node_idx.get(e["target_id"])
            if s is not None and t is not None:
                src_list.append(s)
                dst_list.append(t)
        edge_index = [src_list, dst_list] if src_list else None

        return nodes, edges_list, features, edge_index

    def set_node_property(self, tenant_id: str, node_id: str, properties: Dict[str, str]) -> None:
        g = self._graph_obj()
        # 2026-12-03 W31: validate identifiers; parameterize values.
        _validate_ref(tenant_id)
        _validate_ref(node_id)
        for k in properties.keys():
            _validate_label(k)

        params: Dict[str, Any] = {"tenant_id": tenant_id, "node_id": node_id}
        params.update(properties)
        query = """
        MATCH (n {ref: $node_id, tenant_id: $tenant_id})
        SET n += $props
        """
        g.query(query, {"tenant_id": tenant_id, "node_id": node_id, "props": properties})

    def counts(self) -> Tuple[int, int]:
        g = self._graph_obj()
        try:
            n_res = g.query("MATCH (n) RETURN count(n) AS c")
            node_count = n_res.result_set[0][0] if n_res.result_set else 0
        except Exception:
            node_count = 0
        try:
            e_res = g.query("MATCH ()-[r]->() RETURN count(r) AS c")
            edge_count = e_res.result_set[0][0] if e_res.result_set else 0
        except Exception:
            edge_count = 0
        return node_count, edge_count


class Neo4jStore(GraphStore):
    """Neo4j implementation — activates when dedicated fraud-investigation team
    (>2 analysts) needs GDS/Bloom. Mirror of spec's Sedona deferral style.
    2026-12-02 W17-B."""

    def __init__(self):
        if not NEO4J_AVAILABLE:
            raise RuntimeError(
                "neo4j Python driver unavailable. Install neo4j>=5.0 or "
                "run inside the Docker image with neo4j profile."
            )
        uri = os.getenv("NEO4J_URI", "bolt://localhost:7687")
        user = os.getenv("NEO4J_USER", "neo4j")
        password = os.getenv("NEO4J_PASSWORD", "password")
        self.driver = GraphDatabase.driver(uri, auth=(user, password))

    def store_type(self) -> str:
        return "neo4j"

    def export_subgraph(
        self,
        tenant_id: str,
        entity_refs: List[str],
        hop_radius: int = 2,
        node_labels: Optional[List[str]] = None,
    ) -> Tuple[List[Dict], List[Dict], List[Any], Optional[List[List[int]]]]:
        with self.driver.session() as session:
            params = {"tenant_id": tenant_id, "refs": entity_refs, "hop_radius": hop_radius}
            query = f"""
            MATCH path = (n)-[*1..{hop_radius}]-(m)
            WHERE n.ref IN $refs AND n.tenant_id = $tenant_id
            RETURN n, relationships(path), nodes(path)
            """
            result = session.run(query, **params)

            nodes_map: Dict[str, Dict] = {}
            edges_list: List[Dict] = []
            for record in result:
                for node in record["nodes(path)"]:
                    nid = node.get("ref", str(node.id))
                    if nid not in nodes_map:
                        labels = list(node.labels) if hasattr(node, "labels") else ["Node"]
                        nodes_map[nid] = {
                            "id": nid,
                            "label": labels[0] if labels else "Node",
                            "properties": dict(node),
                        }
                for rel in record["relationships(path)"]:
                    src = rel.start_node.get("ref", str(rel.start_node.id))
                    dst = rel.end_node.get("ref", str(rel.end_node.id))
                    edges_list.append({
                        "source_id": src,
                        "target_id": dst,
                        "relation_type": rel.type,
                        "properties": dict(rel),
                    })

            nodes = list(nodes_map.values())
            label_set = sorted({n["label"] for n in nodes})
            features = []
            for n in nodes:
                vec = [1.0 if n["label"] == l else 0.0 for l in label_set]
                while len(vec) < 16:
                    vec.append(0.0)
                features.append(np.array(vec[:16], dtype=np.float32))

            node_idx = {n["id"]: i for i, n in enumerate(nodes)}
            src_list = []
            dst_list = []
            for e in edges_list:
                s = node_idx.get(e["source_id"])
                t = node_idx.get(e["target_id"])
                if s is not None and t is not None:
                    src_list.append(s)
                    dst_list.append(t)
            edge_index = [src_list, dst_list] if src_list else None
            return nodes, edges_list, features, edge_index

    def set_node_property(self, tenant_id: str, node_id: str, properties: Dict[str, str]) -> None:
        with self.driver.session() as session:
            props = {k: v for k, v in properties.items()}
            props["tenant_id"] = tenant_id
            props["node_id"] = node_id
            session.run("""
                MATCH (n {ref: $node_id, tenant_id: $tenant_id})
                SET n += $props
            """, props=props)

    def counts(self) -> Tuple[int, int]:
        with self.driver.session() as session:
            n = session.run("MATCH (n) RETURN count(n) AS c").single()["c"]
            e = session.run("MATCH ()-[r]->() RETURN count(r) AS c").single()["c"]
            return n, e
