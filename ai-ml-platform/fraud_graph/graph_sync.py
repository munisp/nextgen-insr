"""Fraud-Ring Graph Sync — real platform PG → Neo4j (2026-11-30, W2-D).

Loads the REAL fraud-ring surface into the deployed Neo4j service
(compose service `neo4j`, k8s `ai-ml-platform.yaml`):

  Nodes  Customer / Claim / Agent / Phone / Address
  Edges  (Customer)-[:FILED_CLAIM]->(Claim)
         (Customer)-[:HAS_AGENT]->(Agent)
         (Customer)-[:USES_PHONE]->(Phone)
         (Customer)-[:LIVES_AT]->(Address)
         (Claim)-[:HAS_ASSESSMENT]->(FraudAssessment)

Sources (all real platform tables, read through the same env-wired
IngestionConfig the CT pipeline uses — T-W2A-2 precedence):
  customers / policies / claims   (drizzle/schema.ts)
  fraud_assessments               (drizzle/0098, W2-C)

Shared-entity edges (USES_PHONE / LIVES_AT) are the graph-native form of
the W2-B synthetic-ring semantics (rings share phone/address/payout
accounts); there is no payout-account column on the platform schema, so no
payout edges are created — the absence is documented, not fabricated.

This is an ANALYSIS path: it produces ring-detection reports consumed by
fraud analysts and stored as parquet next to the CT artifacts. It is NOT
wired into the 22-feature fraud-scoring contract (adding a feature would
silently change the W2-B model contract; see report §Neo4j).

Failure posture: the graph is an analysis sidecar, not a scoring path, so
an unreachable Neo4j logs a LOUD warning and the sync returns an honest
`{"status": "skipped"}` — it never blocks CT training and never fakes a
result. A PostgreSQL read failure propagates (fail-closed on data reads).
"""

from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pandas as pd

from continuous_training.data_ingestion import IngestionConfig

logger = logging.getLogger(__name__)

# ── Extraction SQL (real schema, quoted camelCase like the CT queries) ────

CUSTOMERS_SQL = """
    SELECT DISTINCT c.id AS customer_id,
           c."firstName" || ' ' || c."lastName" AS name,
           c.phone, c.address
    FROM customers c
    WHERE c.id IN (SELECT "customerId" FROM policies
                   UNION SELECT "claimantId" FROM claims)
"""

CLAIMS_SQL = """
    SELECT c.id AS claim_id, c."claimantId" AS customer_id,
           c."claimedAmount"::float AS amount,
           c."isFraudSuspected" AS is_fraud,
           c."reportedDate" AS reported_at,
           p."agentId" AS agent_id
    FROM claims c
    JOIN policies p ON c."policyId" = p.id
"""

ASSESSMENTS_SQL = """
    SELECT fa.claim_id, fa.score::float AS score, fa.risk_band,
           fa.model_version, fa.created_at
    FROM fraud_assessments fa
"""

# ── Cypher write batches (MERGE = idempotent re-sync) ─────────────────────

CYPHER_CUSTOMERS = """
UNWIND $rows AS row
MERGE (c:Customer {customer_id: row.customer_id})
SET c.name = row.name
WITH c, row
MERGE (p:Phone {number: row.phone})
MERGE (c)-[:USES_PHONE]->(p)
WITH c, row
WHERE row.address IS NOT NULL AND row.address <> ''
MERGE (a:Address {text: row.address})
MERGE (c)-[:LIVES_AT]->(a)
"""

CYPHER_CLAIMS = """
UNWIND $rows AS row
MATCH (c:Customer {customer_id: row.customer_id})
MERGE (cl:Claim {claim_id: row.claim_id})
SET cl.amount = row.amount, cl.is_fraud = row.is_fraud
MERGE (c)-[:FILED_CLAIM]->(cl)
WITH c, row
WHERE row.agent_id IS NOT NULL
MERGE (ag:Agent {agent_id: row.agent_id})
MERGE (c)-[:HAS_AGENT]->(ag)
"""

CYPHER_ASSESSMENTS = """
UNWIND $rows AS row
MATCH (cl:Claim {claim_id: row.claim_id})
MERGE (fa:FraudAssessment {claim_id: row.claim_id, model_version: row.model_version})
SET fa.score = row.score, fa.risk_band = row.risk_band
MERGE (cl)-[:HAS_ASSESSMENT]->(fa)
"""

# Ring detection: customers sharing a Phone or Address where the cluster
# carries fraud-suspected claims — the graph form of the W2-B ring model.
CYPHER_RING_DETECTION = """
MATCH (c1:Customer)-[:USES_PHONE|LIVES_AT]->(shared)<-[:USES_PHONE|LIVES_AT]-(c2:Customer)
WHERE c1.customer_id < c2.customer_id
WITH c1, c2, collect(DISTINCT labels(shared)[0] + ':' +
       coalesce(shared.number, shared.text)) AS shared_entities
MATCH (c1)-[:FILED_CLAIM]->(cl1:Claim)
MATCH (c2)-[:FILED_CLAIM]->(cl2:Claim)
WITH c1, c2, shared_entities,
     count(DISTINCT cl1) AS n_claims1, count(DISTINCT cl2) AS n_claims2,
     sum(CASE WHEN cl1.is_fraud THEN 1 ELSE 0 END) AS fraud1,
     sum(CASE WHEN cl2.is_fraud THEN 1 ELSE 0 END) AS fraud2,
     sum(cl1.amount) AS amount1, sum(cl2.amount) AS amount2
WHERE fraud1 + fraud2 >= $min_fraud_claims
RETURN c1.customer_id AS customer1, c2.customer_id AS customer2,
       shared_entities, n_claims1, n_claims2, fraud1, fraud2,
       amount1 + amount2 AS total_claimed
ORDER BY fraud1 + fraud2 DESC, total_claimed DESC
LIMIT $limit
"""

CYPHER_SCHEMA = """
CREATE CONSTRAINT customer_id IF NOT EXISTS
  FOR (c:Customer) REQUIRE c.customer_id IS UNIQUE;
CREATE CONSTRAINT claim_id IF NOT EXISTS
  FOR (cl:Claim) REQUIRE cl.claim_id IS UNIQUE;
CREATE CONSTRAINT agent_id IF NOT EXISTS
  FOR (a:Agent) REQUIRE a.agent_id IS UNIQUE;
CREATE CONSTRAINT phone_number IF NOT EXISTS
  FOR (p:Phone) REQUIRE p.number IS UNIQUE;
CREATE CONSTRAINT address_text IF NOT EXISTS
  FOR (a:Address) REQUIRE a.text IS UNIQUE;
"""


@dataclass
class GraphSyncConfig:
    """Connection config — env-wired (compose passes NEO4J_URI/NEO4J_AUTH)."""
    uri: str = "bolt://localhost:7687"
    user: str = "neo4j"
    password: str = ""
    database: str = "neo4j"
    report_dir: Path = Path("continuous_training/graph_reports")
    min_fraud_claims: int = 1
    ring_limit: int = 100

    @classmethod
    def from_env(cls, **overrides: Any) -> "GraphSyncConfig":
        cfg = cls(
            uri=os.environ.get("NEO4J_URI", cls.uri),
            user=os.environ.get("NEO4J_USER", cls.user),
            # NEO4J_AUTH=neo4j/<password> is the compose-native form;
            # NEO4J_PASSWORD is honoured as the split form.
            password=os.environ.get(
                "NEO4J_PASSWORD",
                os.environ.get("NEO4J_AUTH", "neo4j/").split("/", 1)[-1],
            ),
            database=os.environ.get("NEO4J_DATABASE", cls.database),
        )
        if overrides:
            from dataclasses import replace as _replace
            cfg = _replace(cfg, **overrides)
        return cfg


def _rows(df: pd.DataFrame) -> list[dict[str, Any]]:
    """DataFrame → neo4j-driver-safe rows (numpy scalars → python natives,
    NaN → None; the bolt protocol rejects both)."""
    return [
        {k: (None if pd.isna(v) else (v.item() if hasattr(v, "item") else v))
         for k, v in rec.items()}
        for rec in df.to_dict("records")
    ]


class FraudRingGraphSync:
    """Syncs the platform fraud surface into Neo4j and runs ring analysis."""

    def __init__(
        self,
        graph_config: GraphSyncConfig | None = None,
        ingestion_config: IngestionConfig | None = None,
    ) -> None:
        self.graph_config = graph_config or GraphSyncConfig.from_env()
        self.ingestion_config = ingestion_config or IngestionConfig.from_env()

    def _pg(self):
        import psycopg2
        return psycopg2.connect(
            host=self.ingestion_config.pg_host,
            port=self.ingestion_config.pg_port,
            dbname=self.ingestion_config.pg_database,
            user=self.ingestion_config.pg_user,
            password=self.ingestion_config.pg_password,
        )

    def extract(self) -> dict[str, pd.DataFrame]:
        """Read the real platform tables. Failures PROPAGATE (fail-closed
        on data reads — a half-loaded graph is worse than none)."""
        conn = self._pg()
        try:
            return {
                "customers": pd.read_sql(CUSTOMERS_SQL, conn),
                "claims": pd.read_sql(CLAIMS_SQL, conn),
                "assessments": pd.read_sql(ASSESSMENTS_SQL, conn),
            }
        finally:
            conn.close()

    def load(self, data: dict[str, pd.DataFrame], driver: Any) -> dict[str, int]:
        """MERGE-load extracted rows into Neo4j. Returns real counts."""
        counts = {"customers": 0, "claims": 0, "assessments": 0}
        with driver.session(database=self.graph_config.database) as session:
            for stmt in CYPHER_SCHEMA.strip().split(";"):
                stmt = stmt.strip()
                if stmt:
                    session.run(stmt)
            if len(data["customers"]):
                session.run(CYPHER_CUSTOMERS, rows=_rows(data["customers"]))
                counts["customers"] = len(data["customers"])
            if len(data["claims"]):
                session.run(CYPHER_CLAIMS, rows=_rows(data["claims"]))
                counts["claims"] = len(data["claims"])
            if len(data["assessments"]):
                session.run(CYPHER_ASSESSMENTS, rows=_rows(data["assessments"]))
                counts["assessments"] = len(data["assessments"])
        return counts

    def detect_rings(self, driver: Any) -> list[dict[str, Any]]:
        with driver.session(database=self.graph_config.database) as session:
            result = session.run(
                CYPHER_RING_DETECTION,
                min_fraud_claims=self.graph_config.min_fraud_claims,
                limit=self.graph_config.ring_limit,
            )
            return [dict(r) for r in result]

    def run(self) -> dict[str, Any]:
        """Full sync + ring analysis. Honest status in the result."""
        started = time.time()
        try:
            from neo4j import GraphDatabase
        except ImportError:
            logger.warning(
                "GRAPH SYNC SKIPPED: neo4j driver not installed — no graph "
                "analysis produced (this is an analysis sidecar; CT training "
                "is unaffected)."
            )
            return {"status": "skipped", "reason": "neo4j driver not installed"}

        try:
            driver = GraphDatabase.driver(
                self.graph_config.uri,
                auth=(self.graph_config.user, self.graph_config.password),
            )
            driver.verify_connectivity()
        except Exception as exc:
            logger.warning(
                "GRAPH SYNC SKIPPED: Neo4j unreachable at %s (%s: %s) — no "
                "graph analysis produced (analysis sidecar; CT unaffected).",
                self.graph_config.uri, type(exc).__name__, exc,
            )
            return {"status": "skipped", "reason": f"neo4j unreachable: {exc}"}

        try:
            data = self.extract()
            counts = self.load(data, driver)
            rings = self.detect_rings(driver)
        finally:
            driver.close()

        report = {
            "status": "ok",
            "loaded": counts,
            "n_ring_pairs": len(rings),
            "elapsed_s": round(time.time() - started, 2),
        }
        report_dir = Path(self.graph_config.report_dir)
        report_dir.mkdir(parents=True, exist_ok=True)
        if rings:
            pd.DataFrame(rings).to_parquet(
                report_dir / f"fraud_rings_{int(time.time())}.parquet", index=False
            )
        with open(report_dir / "last_sync.json", "w") as f:
            json.dump(report, f, indent=2)
        return report
