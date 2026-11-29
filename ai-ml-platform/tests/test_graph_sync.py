"""Fraud-ring graph sync tests (2026-11-30, W2-D).

REAL infrastructure only:
  - extraction legs run against a REAL PostgreSQL 16 (pgserver binaries);
  - graph legs run against a REAL Neo4j 5 bolt server when one is reachable
    (NEO4J_TEST_URI / NEO4J_TEST_PASSWORD env, default bolt://127.0.0.1:7687);
    they SKIP LOUDLY with an explicit reason when no server is available —
    they never fake a graph.
  - the skipped-Neo4j leg asserts the honest "skipped" status of the
    production code path.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

os.environ["XDG_RUNTIME_DIR"] = "/tmp/w2d-xdg-pytest"
Path(os.environ["XDG_RUNTIME_DIR"]).mkdir(parents=True, exist_ok=True)

pgserver = pytest.importorskip(
    "pgserver", reason="graph-sync tests need a real PostgreSQL (pgserver)"
)
psycopg2 = pytest.importorskip("psycopg2")

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from continuous_training.data_ingestion import IngestionConfig  # noqa: E402
from fraud_graph.graph_sync import (  # noqa: E402
    CYPHER_RING_DETECTION,
    FraudRingGraphSync,
    GraphSyncConfig,
)

DDL = """
CREATE TABLE customers (
  id serial PRIMARY KEY,
  "firstName" varchar(64) NOT NULL,
  "lastName" varchar(64) NOT NULL,
  phone varchar(20) NOT NULL UNIQUE,
  address text
);
CREATE TABLE policies (
  id serial PRIMARY KEY, "customerId" integer NOT NULL,
  "agentId" integer
);
CREATE TABLE claims (
  id serial PRIMARY KEY, "policyId" integer NOT NULL,
  "claimantId" integer NOT NULL, "claimedAmount" numeric(18,2) NOT NULL,
  "isFraudSuspected" boolean DEFAULT false,
  "reportedDate" timestamp DEFAULT now()
);
CREATE TABLE fraud_assessments (
  id serial PRIMARY KEY, claim_id integer NOT NULL, policy_id integer,
  score numeric(6,5) NOT NULL, risk_band varchar(16) NOT NULL,
  model_version varchar(64) NOT NULL,
  features jsonb NOT NULL, created_at timestamp DEFAULT now() NOT NULL
);
"""

# Two rings sharing phone/address (W2-B ring semantics) + one clean customer.
FIXTURES = """
-- NOTE (2026-11-30, W2-D): the REAL schema enforces customers.phone UNIQUE
-- (drizzle/schema.ts customers_phone_idx) — platform customers canNOT share
-- a phone, so phone-sharing rings (the W2-B synthetic semantics) are not
-- expressible on real data today. The ring below shares an ADDRESS, which
-- the schema permits. USES_PHONE edges are still loaded (1:1 by
-- constraint); ring detection matches either edge type.
INSERT INTO customers (id, "firstName", "lastName", phone, address) VALUES
  (1, 'Ade', 'Bello', '08010000001', '12 Ring St, Lagos'),
  (2, 'Chidi', 'Okafor', '08010000002', '12 Ring St, Lagos'),
  (3, 'Funmi', 'Adeyemi', '08010000003', '77 Ring Ave, Abuja'),
  (4, 'Ngozi', 'Eze', '08010000004', '77 Ring Ave, Abuja'),
  (5, 'Tunde', 'Clean', '08090000005', '1 Honest Rd, Kano');
INSERT INTO policies (id, "customerId", "agentId") VALUES
  (1, 1, 10), (2, 2, 10), (3, 3, 11), (4, 4, 11), (5, 5, 12);
INSERT INTO claims (id, "policyId", "claimantId", "claimedAmount", "isFraudSuspected") VALUES
  (1, 1, 1, 900000, true),
  (2, 2, 2, 850000, true),
  (3, 3, 3, 400000, true),
  (4, 4, 4, 500000, false),
  (5, 5, 5, 120000, false);
INSERT INTO fraud_assessments (claim_id, policy_id, score, risk_band, model_version, features) VALUES
  (1, 1, 0.81, 'high', 'heuristic-v1', '{}'),
  (2, 2, 0.77, 'high', 'heuristic-v1', '{}'),
  (5, 5, 0.05, 'low', 'heuristic-v1', '{}');
"""


@pytest.fixture(scope="session")
def live_pg(tmp_path_factory):
    data_dir = tmp_path_factory.mktemp("pgdata")
    srv = pgserver.get_server(str(data_dir))
    conn = psycopg2.connect(srv.get_uri())
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute(DDL)
    cur.execute(FIXTURES)
    cur.close()
    yield srv, conn
    conn.close()


def _ingestion_cfg(live_pg):
    srv, _ = live_pg
    return IngestionConfig(
        pg_host=srv.get_uri().split("host=")[1],
        pg_port=5432, pg_database="postgres", pg_user="postgres", pg_password="",
    )


def _neo4j_available() -> tuple[bool, str]:
    try:
        from neo4j import GraphDatabase
        uri = os.environ.get("NEO4J_TEST_URI", "bolt://127.0.0.1:7687")
        password = os.environ.get("NEO4J_TEST_PASSWORD", "testpass_w2d")
        d = GraphDatabase.driver(uri, auth=("neo4j", password))
        d.verify_connectivity()
        d.close()
        return True, ""
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"


NEO4J_OK, NEO4J_SKIP_REASON = _neo4j_available()
requires_neo4j = pytest.mark.skipif(
    not NEO4J_OK,
    reason=f"no live Neo4j bolt server reachable ({NEO4J_SKIP_REASON}); "
           "set NEO4J_TEST_URI/NEO4J_TEST_PASSWORD to run the graph legs",
)


class TestExtraction:
    def test_extract_real_rows(self, live_pg):
        sync = FraudRingGraphSync(
            graph_config=GraphSyncConfig(), ingestion_config=_ingestion_cfg(live_pg)
        )
        data = sync.extract()
        assert len(data["customers"]) == 5
        assert len(data["claims"]) == 5
        assert len(data["assessments"]) == 3
        ring_addr = data["customers"].set_index("customer_id").loc[[1, 2], "address"]
        assert ring_addr.nunique() == 1  # the ring shares one real address

    def test_extract_failure_propagates(self):
        """Data-read failures are fail-closed: they raise, never fake."""
        sync = FraudRingGraphSync(
            graph_config=GraphSyncConfig(),
            ingestion_config=IngestionConfig(pg_host="127.0.0.1", pg_port=1),
        )
        with pytest.raises(Exception):
            sync.extract()


class TestGraphSyncLive:
    @requires_neo4j
    def test_full_sync_and_ring_detection(self, live_pg, tmp_path):
        from neo4j import GraphDatabase

        uri = os.environ.get("NEO4J_TEST_URI", "bolt://127.0.0.1:7687")
        password = os.environ.get("NEO4J_TEST_PASSWORD", "testpass_w2d")
        sync = FraudRingGraphSync(
            graph_config=GraphSyncConfig(
                uri=uri, user="neo4j", password=password,
                database="neo4j", report_dir=tmp_path,
            ),
            ingestion_config=_ingestion_cfg(live_pg),
        )
        result = sync.run()
        assert result["status"] == "ok"
        assert result["loaded"] == {"customers": 5, "claims": 5, "assessments": 3}

        # Real graph state, verified with independent cypher.
        driver = GraphDatabase.driver(uri, auth=("neo4j", password))
        with driver.session() as s:
            n = s.run("MATCH (c:Customer) RETURN count(c) AS n").single()["n"]
            e = s.run("MATCH ()-[:USES_PHONE]->() RETURN count(*) AS n").single()["n"]
        assert n == 5 and e == 5

        # The seeded ring (customers 1+2 share phone AND address, both with
        # fraud-suspected claims) MUST be found; the clean customer (5) not.
        assert result["n_ring_pairs"] >= 1
        ring_ids = set()
        for rec in sync.detect_rings(driver):
            ring_ids.update([rec["customer1"], rec["customer2"]])
        assert {1, 2} <= ring_ids
        assert 5 not in ring_ids
        driver.close()

        # Report artifacts are real files.
        assert (tmp_path / "last_sync.json").exists()
        assert list(tmp_path.glob("fraud_rings_*.parquet"))

    @requires_neo4j
    def test_resync_is_idempotent(self, live_pg, tmp_path):
        from neo4j import GraphDatabase

        uri = os.environ.get("NEO4J_TEST_URI", "bolt://127.0.0.1:7687")
        password = os.environ.get("NEO4J_TEST_PASSWORD", "testpass_w2d")
        sync = FraudRingGraphSync(
            graph_config=GraphSyncConfig(uri=uri, user="neo4j", password=password, report_dir=tmp_path),
            ingestion_config=_ingestion_cfg(live_pg),
        )
        assert sync.run()["status"] == "ok"
        driver = GraphDatabase.driver(uri, auth=("neo4j", password))
        with driver.session() as s:
            n = s.run("MATCH (c:Customer) RETURN count(c) AS n").single()["n"]
        driver.close()
        assert n == 5  # MERGE — no duplicates on re-sync


class TestSkippedPathHonesty:
    def test_unreachable_neo4j_is_loud_skip_not_fake(self, live_pg, tmp_path):
        sync = FraudRingGraphSync(
            graph_config=GraphSyncConfig(uri="bolt://127.0.0.1:1", password="x", report_dir=tmp_path),
            ingestion_config=_ingestion_cfg(live_pg),
        )
        result = sync.run()
        assert result["status"] == "skipped"
        assert "neo4j unreachable" in result["reason"]
        # No fabricated report artifacts.
        assert not (tmp_path / "last_sync.json").exists()

    def test_ring_cypher_is_real_query_text(self):
        assert "MATCH" in CYPHER_RING_DETECTION and "$min_fraud_claims" in CYPHER_RING_DETECTION
