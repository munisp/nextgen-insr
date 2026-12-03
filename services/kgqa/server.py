"""
services/kgqa/server.py — EPR-KGQA gRPC/HTTP service.
2026-12-02 W17-B

NL→Cypher over the insurance KG:
- ollama LLM (via HTTP) with graph schema injected
- Constrained-generation prompt
- READ-ONLY enforcement (parse + reject any non-READ cypher)
- Result cap
- Full audit log (question, generated cypher, row count, latency)

Bi-directional with GNN: fraud_score node properties queryable in NL.
KGQA query log table (kgqa_audit) feeds feature ideas.
"""

import os
import re
import json
import logging
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any, Tuple
from dataclasses import dataclass, asdict
from concurrent import futures

import grpc
import httpx

# Protobuf generated — created at build time
try:
    import kgqa_v1_pb2 as pb
    import kgqa_v1_pb2_grpc as pb_grpc
except ImportError:
    import sys
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    # Build-time fallback
    import subprocess
    proto_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "proto")
    if os.path.exists(os.path.join(proto_dir, "kgqa_v1.proto")):
        subprocess.run([
            sys.executable, "-m", "grpc_tools.protoc",
            "-I" + proto_dir,
            "--python_out=" + os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "--grpc_python_out=" + os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            os.path.join(proto_dir, "kgqa_v1.proto")
        ], check=True)
    import kgqa_v1_pb2 as pb
    import kgqa_v1_pb2_grpc as pb_grpc

# FalkorDB
try:
    from falkordb import FalkorDB
    FALKORDB_AVAILABLE = True
except ImportError:
    FALKORDB_AVAILABLE = False

# Postgres for audit log
import psycopg2

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger(__name__)

# ── Configuration ───────────────────────────────────────────────────────────

PORT = int(os.getenv("PORT", "8201"))
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://localhost:11434")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "llama3.2:3b")
OLLAMA_TIMEOUT = float(os.getenv("OLLAMA_TIMEOUT", "15"))
FALKORDB_URL = os.getenv("FALKORDB_URL", "redis://localhost:6379")
FALKORDB_GRAPH = os.getenv("FALKORDB_GRAPH", "fraud_graph")
DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://localhost/insureportal")
MAX_RESULTS = int(os.getenv("KGQA_MAX_RESULTS", "100"))

# ── Insurance KG Schema (injected into LLM prompt) ──────────────────────────

INSURANCE_KG_SCHEMA = """
Insurance Knowledge Graph Schema:

Nodes:
  (Claim {id, ref, claim_number, amount, status, claim_type, incident_date, tenant_id})
  (Policy {id, ref, policy_number, premium, product_id, status, start_date, end_date, tenant_id})
  (Member {id, ref, member_number, name, email, phone, registration_date, tenant_id})
  (Device {id, ref, imei, device_type, tenant_id})
  (BankAccount {id, ref, account_number, bank_code, tenant_id})
  (Agent {id, ref, agent_code, name, tier, tenant_id})
  (Garage {id, ref, garage_name, location, tenant_id})

Relationships:
  (Claim)-[:CLAIM_ON_POLICY]->(Policy)
  (Claim)-[:FILED_BY]->(Member)
  (Member)-[:OWNS_DEVICE]->(Device)
  (Member)-[:LINKED_ACCOUNT]->(BankAccount)
  (Claim)-[:HANDLED_BY]->(Agent)
  (Claim)-[:REPAIRED_AT]->(Garage)
  (Claim)-[:SHARED_DEVICE]->(Claim)  // when same device/IMEI across claims
  (Claim)-[:SHARED_ACCOUNT]->(Claim)  // when same bank account across claims

Properties written by GNN:
  (Claim {fraud_score, score_model_version, scored_at})

Query patterns:
  - Find claims by member: MATCH (c:Claim)-[:FILED_BY]->(m:Member {ref: $member_id}) RETURN c
  - Find shared devices: MATCH (c1:Claim)-[:SHARED_DEVICE]->(c2:Claim) RETURN c1, c2
  - Find high fraud scores: MATCH (c:Claim) WHERE c.fraud_score > 0.7 RETURN c
  - Count claims per agent: MATCH (c:Claim)-[:HANDLED_BY]->(a:Agent) RETURN a.name, count(c)
"""

# ── READ-ONLY Enforcement ───────────────────────────────────────────────────

WRITE_KEYWORDS = [
    "create", "merge", "set", "delete", "remove", "drop",
    "load", "call", "apoc", "gds",
]


def is_read_only_cypher(cypher: str) -> Tuple[bool, Optional[str]]:
    """Parse and reject any non-READ cypher. Returns (ok, reason)."""
    normalized = cypher.lower()
    # Remove comments to avoid bypass
    normalized = re.sub(r"//.*", "", normalized)
    normalized = re.sub(r"/\*.*?\*/", "", normalized, flags=re.DOTALL)

    for kw in WRITE_KEYWORDS:
        # Use word boundary check
        if re.search(rf"\b{kw}\b", normalized):
            return False, f"WRITE_KEYWORD_BLOCKED: '{kw}' detected in query"
    return True, None


# ── Ollama Client (compatible with server/lib/ollamaClient.ts HTTP shape) ───

class OllamaKGQAClient:
    """HTTP client for ollama /api/generate. Fail-loud on any error."""

    def __init__(self, base_url: str, model: str, timeout: float):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout = timeout
        self.client = httpx.Client(timeout=timeout)

    def generate(self, prompt: str) -> Dict[str, Any]:
        url = f"{self.base_url}/api/generate"
        payload = {
            "model": self.model,
            "prompt": prompt,
            "stream": False,
            "options": {"temperature": 0.1, "num_predict": 512},
        }
        try:
            resp = self.client.post(url, json=payload)
            resp.raise_for_status()
            data = resp.json()
            return {"ok": True, "text": data.get("response", ""), "model": data.get("model", self.model)}
        except httpx.TimeoutException:
            return {"ok": False, "error": "ollama_timeout", "text": ""}
        except httpx.HTTPStatusError as e:
            return {"ok": False, "error": f"ollama_http_{e.response.status_code}", "text": ""}
        except Exception as e:
            return {"ok": False, "error": f"ollama_unavailable: {e}", "text": ""}


# ── Cypher Generation ───────────────────────────────────────────────────────

SYSTEM_PROMPT = """You are a Cypher query generator for an insurance knowledge graph.
Your ONLY job is to translate a natural-language question into a READ-ONLY Cypher query.

Rules (never violate):
1. ONLY generate MATCH, OPTIONAL MATCH, WHERE, RETURN, ORDER BY, LIMIT, WITH, UNWIND, CALL {{ subquery }} (read-only), COUNT, COLLECT, DISTINCT, AS.
2. NEVER use CREATE, MERGE, SET, DELETE, REMOVE, DROP, LOAD CSV, CALL apoc.*, CALL gds.*.
3. Always filter by tenant_id when querying claims, policies, or members.
4. Use parameter placeholders ($param) for user input, never string concatenation.
5. Limit results to {max_results} rows maximum.
6. If the question cannot be answered with the schema, return: UNANSWERABLE.

Schema:
{schema}

Question: {question}

Generate ONLY the Cypher query (no explanation, no markdown fences):
"""


def generate_cypher(question: str, schema: str, ollama: OllamaKGQAClient, max_results: int = MAX_RESULTS) -> Tuple[str, float, str]:
    """Generate Cypher from NL question. Returns (cypher, latency_ms, model)."""
    prompt = SYSTEM_PROMPT.format(schema=schema, question=question, max_results=max_results)
    started = time.time()
    result = ollama.generate(prompt)
    latency_ms = (time.time() - started) * 1000

    if not result["ok"]:
        raise RuntimeError(f"ollama_unavailable: {result.get('error', 'unknown')}")

    text = result["text"].strip()
    # Strip markdown fences if any
    text = re.sub(r"^```cypher\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    text = text.strip()

    if text.upper() == "UNANSWERABLE":
        return "UNANSWERABLE", latency_ms, result.get("model", "unknown")

    # Validate read-only
    ok, reason = is_read_only_cypher(text)
    if not ok:
        raise RuntimeError(f"cypher_security_rejected: {reason}")

    # Enforce LIMIT
    if not re.search(r"\bLIMIT\b", text, re.IGNORECASE):
        text = f"{text} LIMIT {max_results}"

    return text, latency_ms, result.get("model", "unknown")


# ── FalkorDB Query Execution ────────────────────────────────────────────────

class FalkorDBQueryExecutor:
    def __init__(self, url: str, graph_name: str):
        if not FALKORDB_AVAILABLE:
            raise RuntimeError("falkordb unavailable")
        self.db = FalkorDB.from_url(url)
        self.graph = self.db.select_graph(graph_name)

    def execute(self, cypher: str, params: Optional[Dict] = None) -> Tuple[List[Dict], int]:
        result = self.graph.query(cypher, params)
        rows = []
        if result.result_set:
            for record in result.result_set:
                row = {}
                for i, val in enumerate(record):
                    row[f"col_{i}"] = val
                rows.append(row)
        return rows, len(rows)


# ── Audit Log ───────────────────────────────────────────────────────────────

def ensure_audit_table():
    """Ensure kgqa_audit table exists (Postgres)."""
    conn = psycopg2.connect(DATABASE_URL)
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE IF NOT EXISTS kgqa_audit (
            id SERIAL PRIMARY KEY,
            question TEXT NOT NULL,
            generated_cypher TEXT,
            row_count INTEGER,
            latency_ms NUMERIC,
            model_version TEXT,
            tenant_id TEXT,
            error TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_kgqa_audit_tenant ON kgqa_audit(tenant_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_kgqa_audit_created ON kgqa_audit(created_at);
    """)
    conn.commit()
    cur.close()
    conn.close()


def log_audit(
    question: str,
    cypher: Optional[str],
    row_count: int,
    latency_ms: float,
    model_version: str,
    tenant_id: str,
    error: Optional[str] = None,
):
    try:
        conn = psycopg2.connect(DATABASE_URL)
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO kgqa_audit (question, generated_cypher, row_count, latency_ms, model_version, tenant_id, error)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
        """, (question, cypher, row_count, latency_ms, model_version, tenant_id, error))
        conn.commit()
        cur.close()
        conn.close()
    except Exception as e:
        logger.warning("kgqa_audit write failed (non-fatal): %s", e)


# ── gRPC Service ────────────────────────────────────────────────────────────

class KGQAServicer(pb_grpc.KGQAServiceServicer):
    def __init__(self):
        self.ollama = OllamaKGQAClient(OLLAMA_URL, OLLAMA_MODEL, OLLAMA_TIMEOUT)
        self.executor: Optional[FalkorDBQueryExecutor] = None
        try:
            self.executor = FalkorDBQueryExecutor(FALKORDB_URL, FALKORDB_GRAPH)
            logger.info("FalkorDB executor connected")
        except Exception as e:
            logger.error("FalkorDB executor failed: %s", e)
        ensure_audit_table()

    def Query(self, request: pb.QueryRequest, context) -> pb.QueryResponse:
        tenant_id = request.tenant_id or "default"
        question = request.question.strip()
        if not question:
            context.set_code(grpc.StatusCode.INVALID_ARGUMENT)
            context.set_details("question required")
            return pb.QueryResponse()

        # Generate Cypher
        try:
            cypher, latency_ms, model = generate_cypher(
                question, INSURANCE_KG_SCHEMA, self.ollama
            )
        except RuntimeError as e:
            err = str(e)
            log_audit(question, None, 0, 0.0, "unknown", tenant_id, error=err)
            if "ollama_unavailable" in err or "ollama_timeout" in err:
                context.set_code(grpc.StatusCode.UNAVAILABLE)
            else:
                context.set_code(grpc.StatusCode.PERMISSION_DENIED)
            context.set_details(err)
            return pb.QueryResponse()

        if cypher == "UNANSWERABLE":
            log_audit(question, "UNANSWERABLE", 0, latency_ms, model, tenant_id)
            return pb.QueryResponse(
                answer="I cannot answer that with the available graph schema.",
                cypher_query="UNANSWERABLE",
                row_count=0,
                latency_ms=latency_ms,
                model_version=model,
            )

        # Execute Cypher
        if self.executor is None:
            log_audit(question, cypher, 0, latency_ms, model, tenant_id, error="graph_store_unavailable")
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details("graph_store_unavailable: FalkorDB not reachable")
            return pb.QueryResponse()

        try:
            rows, row_count = self.executor.execute(cypher)
        except Exception as e:
            logger.exception("Cypher execution failed")
            log_audit(question, cypher, 0, latency_ms, model, tenant_id, error=f"cypher_exec: {e}")
            context.set_code(grpc.StatusCode.INTERNAL)
            context.set_details(f"cypher_execution_failed: {e}")
            return pb.QueryResponse()

        log_audit(question, cypher, row_count, latency_ms, model, tenant_id)

        # Format answer
        answer_text = json.dumps(rows[:MAX_RESULTS], indent=2, default=str)
        if len(rows) > MAX_RESULTS:
            answer_text += f"\n... ({len(rows) - MAX_RESULTS} more rows truncated)"

        return pb.QueryResponse(
            answer=answer_text,
            cypher_query=cypher,
            row_count=row_count,
            latency_ms=latency_ms,
            model_version=model,
        )

    def Health(self, request: pb.HealthRequest, context) -> pb.HealthResponse:
        ollama_ok = False
        try:
            r = self.ollama.generate("ping")
            ollama_ok = r["ok"]
        except Exception:
            pass
        return pb.HealthResponse(
            status="healthy" if self.executor and ollama_ok else "degraded",
            ollama_status="up" if ollama_ok else "down",
            graph_status="up" if self.executor else "down",
        )


# ── Server Entrypoint ───────────────────────────────────────────────────────

def serve():
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    pb_grpc.add_KGQAServiceServicer_to_server(KGQAServicer(), server)
    from grpc_health.v1 import health_pb2_grpc, health_pb2
    from grpc_health.v1.health import HealthServicer
    health_servicer = HealthServicer()
    health_servicer.set("kgqa.KGQAService", health_pb2.HealthCheckResponse.SERVING)
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)

    addr = f"[::]:{PORT}"
    # 2026-12-04 (W34, W27 ticket): TLS (mTLS optional) via grpc_tls —
    # production refuses to start without GRPC_TLS_SERVER_CERT/KEY.
    from grpc_tls import add_service_port

    add_service_port(server, addr)
    server.start()
    logger.info("KGQA gRPC server listening on %s", addr)
    server.wait_for_termination()


if __name__ == "__main__":
    serve()
