"""
gnn_fraud/graph_store.py — GraphStore abstraction with FalkorDB impl.
2026-12-06 W31: All Cypher queries are now parameterized. Labels and
relationship types use strict allowlist validation at the boundary.

Honest deferral: Neo4j profile available when FRAUD_INVESTIGATION_TEAM_SIZE>2.
FalkorDB is primary (ops cost). Neo4j activates for GDS/Bloom needs.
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


# 2026-12-06 W31: strict allowlist for Cypher identifiers (labels, rel-types,
# property keys) that cannot be parameterized in Cypher.
_ALLOWED_IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _validate_identifier(name: str, context: str = "identifier") -> None:
    if not _ALLOWED_IDENTIFIER.match(name):
        raise ValueError(
            f"Invalid Cypher {context}: {name!r} (must match {_ALLOWED_IDENTIFIER.pattern})"
        )


def _validate_identifiers(names: List[str], context: str = "identifier") -> None:
    for n in names:
        _validate_identifier(n, context)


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
    """FalkorDB implementation — primary graph store (ops cost).
    2026-12-06 W31: Cypher queries are fully parameterized."""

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

        # 2026-12-06 W31: validate node_labels against allowlist
        if node_labels is not None:
            _validate_identifiers(node_labels, "node_label")

        # Build parameterized Cypher query
        # entity_refs and tenant_id are parameterized; hop_radius is validated as int
        if not isinstance(hop_radius, int) or hop_radius < 1 or hop_radius > 10:
            raise ValueError("hop_radius must be an integer between 1 and 10")

        query = f"""
        MATCH path = (n)-[*1..{hop_radius}]-(m)
        WHERE n.ref IN $entity_refs AND n.tenant_id = $tenant_id
        """

        if node_labels:
            label_list = ":" + "|:".join(node_labels)
            query += f" AND (n:{label_list} OR m:{label_list})"

        query += """
        RETURN n, relationships(path), nodes(path)
        """

        result = g.query(query, params={"entity_refs": entity_refs, "tenant_id": tenant_id})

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
        # 2026-12-06 W31: validate property keys against allowlist
        for k in properties.keys():
            _validate_identifier(k, "property_key")

        # Build parameterized SET clause
        set_clauses = []
        params: Dict[str, Any] = {"node_id": node_id, "tenant_id": tenant_id}
        for k, v in properties.items():
            param_key = f"prop_{k}"
            params[param_key] = v
            set_clauses.append(f"n.{k} = ${param_key}")

        set_str = ", ".join(set_clauses)
        query = f"""
        MATCH (n {{ref: $node_id, tenant_id: $tenant_id}})
        SET {set_str}
        """
        g.query(query, params=params)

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
    2026-12-06 W31: Cypher queries are fully parameterized."""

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
        # 2026-12-06 W31: validate node_labels against allowlist
        if node_labels is not None:
            _validate_identifiers(node_labels, "node_label")

        if not isinstance(hop_radius, int) or hop_radius < 1 or hop_radius > 10:
            raise ValueError("hop_radius must be an integer between 1 and 10")

        with self.driver.session() as session:
            query = f"""
            MATCH path = (n)-[*1..{hop_radius}]-(m)
            WHERE n.ref IN $entity_refs AND n.tenant_id = $tenant_id
            """
            if node_labels:
                label_list = ":" + "|:".join(node_labels)
                query += f" AND (n:{label_list} OR m:{label_list})"
            query += """
            RETURN n, relationships(path), nodes(path)
            """
            result = session.run(query, entity_refs=entity_refs, tenant_id=tenant_id)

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
        # 2026-12-06 W31: validate property keys against allowlist
        for k in properties.keys():
            _validate_identifier(k, "property_key")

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
