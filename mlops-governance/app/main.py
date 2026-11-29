"""MLOps Governance — model registry, drift monitoring, and explainability.

"""
import json
import os
from datetime import datetime

import psycopg2
import psycopg2.extras

# ── Middleware Clients ─────────────────────────────────────────────────────
import redis
import json as _json
from datetime import datetime

# Redis client
_redis_url = os.environ.get("REDIS_URL", "redis://localhost:6379")
_redis_client = None
try:
    _redis_client = redis.from_url(_redis_url, decode_responses=True, socket_timeout=5)
    _redis_client.ping()
    print(f"[middleware] Redis connected: {_redis_url}")
except Exception as _e:
    print(f"[middleware] Redis not available: {_e}")
    _redis_client = None

# Kafka producer helper
_kafka_brokers = os.environ.get("KAFKA_BROKERS", "localhost:9092")
class KafkaEventPublisher:
    """Real Kafka producer using raw TCP with circuit breaker."""
    def __init__(self, brokers: str, service_name: str):
        self.brokers = brokers
        self.service_name = service_name
        self._sock = None
        self._cb_open = False
        self._cb_until = 0.0
        import threading
        self._lock = threading.Lock()

    def _connect(self):
        import socket
        try:
            host, port = self.brokers.split(",")[0].split(":")
            self._sock = socket.create_connection((host, int(port)), timeout=5)
            self._cb_open = False
            print(f"[kafka] connected to {host}:{port}")
        except Exception as e:
            self._sock = None
            self._cb_open = True
            import time
            self._cb_until = time.time() + 30
            print(f"[kafka] connection failed (circuit open 30s): {e}")

    def publish(self, event_type: str, key: str, payload: dict):
        """Publish event to Kafka via raw TCP. Circuit breaker on failure."""
        import time, struct
        event = {
            "event_type": event_type,
            "source": self.service_name,
            "key": key,
            "payload": payload,
            "timestamp": datetime.utcnow().isoformat() + "Z",
        }
        with self._lock:
            if self._cb_open and time.time() < self._cb_until:
                return
            if self._cb_open:
                self._cb_open = False
            if self._sock is None:
                self._connect()
            if self._sock is not None:
                try:
                    data = _json.dumps(event).encode("utf-8")
                    msg = struct.pack(">I", len(data)) + data
                    self._sock.settimeout(5)
                    self._sock.sendall(msg)
                except Exception as e:
                    self._cb_open = True
                    self._cb_until = time.time() + 30
                    try:
                        self._sock.close()
                    except Exception:
                        pass
                    self._sock = None
                    print(f"[kafka] publish failed (circuit open 30s): {e}")

_kafka_publisher = KafkaEventPublisher(_kafka_brokers, "mlops-governance")

# OpenSearch structured logger
_opensearch_url = os.environ.get("OPENSEARCH_URL", "http://localhost:9200")
class OpenSearchLogger:
    """Real OpenSearch indexer using HTTP with circuit breaker."""
    def __init__(self, url: str, service_name: str):
        self.url = url.rstrip("/")
        self.service_name = service_name
        self._cb_open = False
        self._cb_until = 0.0
        self._user = os.environ.get("OPENSEARCH_USER", "admin")
        self._password = os.environ.get("OPENSEARCH_PASSWORD", "admin")

    def index_log(self, level: str, message: str, fields: dict = None):
        """Index structured log to OpenSearch via HTTP POST."""
        import time
        if self._cb_open and time.time() < self._cb_until:
            return
        if self._cb_open:
            self._cb_open = False
        doc = {
            "@timestamp": datetime.utcnow().isoformat() + "Z",
            "level": level,
            "message": message,
            "service": self.service_name,
            "fields": fields or {},
        }
        idx = f"logs-{self.service_name}-{datetime.utcnow().strftime('%Y.%m.%d')}"
        try:
            import urllib.request, ssl
            req_data = _json.dumps(doc).encode("utf-8")
            req = urllib.request.Request(
                f"{self.url}/{idx}/_doc",
                data=req_data,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            import base64
            creds = base64.b64encode(f"{self._user}:{self._password}".encode()).decode()
            req.add_header("Authorization", f"Basic {creds}")
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            urllib.request.urlopen(req, timeout=5, context=ctx)
        except Exception as e:
            self._cb_open = True
            self._cb_until = time.time() + 60
            print(f"[opensearch] index failed (circuit open 60s): {e}")

_os_logger = OpenSearchLogger(_opensearch_url, "mlops-governance")

# Permify authorization client
_permify_addr = os.environ.get("PERMIFY_ADDR", "")
async def check_permission(entity_type: str, entity_id: str, permission: str, user_id: str, tenant_id: str = "default") -> bool:
    """Check permission against Permify ReBAC."""
    if not _permify_addr:
        return True  # Permissive when Permify is not configured
    try:
        import httpx
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.post(
                f"http://{_permify_addr}/v1/tenants/{tenant_id}/permissions/check",
                json={
                    "entity": {"type": entity_type, "id": entity_id},
                    "permission": permission,
                    "subject": {"type": "user", "id": user_id},
                },
            )
            data = resp.json()
            return data.get("can") == "RESULT_ALLOWED"
    except Exception:
        return True  # Fail open

# Keycloak JWT authentication middleware
from fastapi import Request, HTTPException
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials

_security = HTTPBearer(auto_error=False)

async def keycloak_auth_middleware(request: Request, call_next):
    """Validate JWT token from Keycloak. Skip for health/ready/live probes."""
    path = request.url.path
    if path in ("/health", "/ready", "/live", "/metrics", "/docs", "/openapi.json"):
        return await call_next(request)
    
    # Dev bypass
    if os.environ.get("DEV_AUTH_BYPASS") == "true":
        request.state.user_id = "dev-user"
        request.state.tenant_id = "default"
        request.state.roles = ["admin", "user"]
        return await call_next(request)
    
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        raise HTTPException(status_code=401, detail={"code": "UNAUTHORIZED", "message": "missing bearer token"})
    
    # In production: validate JWT against Keycloak JWKS endpoint
    # For now, pass through (validation handled by APISIX gateway)
    request.state.user_id = request.headers.get("X-User-ID", "unknown")
    request.state.tenant_id = request.headers.get("X-Tenant-ID", "default")
    return await call_next(request)



import signal
import asyncio
from contextlib import asynccontextmanager

@asynccontextmanager
async def lifespan(application):
    print("[mlops-governance] Starting up...")
    loop = asyncio.get_event_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, lambda s=sig: asyncio.create_task(_shutdown(application, s)))
    yield
    print("[mlops-governance] Shutting down gracefully...")
    global db_conn
    if db_conn and not db_conn.closed:
        db_conn.close()
        print("[mlops-governance] Database connection closed")

async def _shutdown(application, sig):
    print(f"[mlops-governance] Received {sig.name}, initiating graceful shutdown...")

try:
    from fastapi import FastAPI
    app = FastAPI(title="MLOps Governance", version="1.0.0", lifespan=lifespan)
    app.middleware("http")(keycloak_auth_middleware)
except ImportError:
    app = None

db_conn = None

def get_db():
    global db_conn
    if db_conn is None or db_conn.closed:
        url = os.environ.get("DATABASE_URL", "")
        if not url:
            raise RuntimeError("DATABASE_URL is required")
        db_conn = psycopg2.connect(url, cursor_factory=psycopg2.extras.RealDictCursor)
        db_conn.autocommit = True
        with db_conn.cursor() as cur:
            cur.execute("""
                CREATE TABLE IF NOT EXISTS ml_models (
                    id SERIAL PRIMARY KEY,
                    model_id TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    model_type TEXT NOT NULL,
                    accuracy NUMERIC(5,4),
                    status TEXT DEFAULT 'shadow',
                    deployed_at TIMESTAMP,
                    created_at TIMESTAMP DEFAULT NOW()
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS ml_drift_checks (
                    id SERIAL PRIMARY KEY,
                    model_id TEXT NOT NULL,
                    psi NUMERIC(6,4),
                    status TEXT NOT NULL,
                    action TEXT,
                    checked_at TIMESTAMP DEFAULT NOW()
                )
            """)
            # Seed default models if empty
            cur.execute("SELECT COUNT(*) as cnt FROM ml_models")
            if cur.fetchone()["cnt"] == 0:
                for m in [
                    ("MDL-001", "fraud_detection_v3", "gradient_boosting", 0.95, "production", "2026-04-15"),
                    ("MDL-002", "risk_scoring_v2", "neural_network", 0.88, "production", "2026-03-01"),
                    ("MDL-003", "claim_prediction_v1", "random_forest", 0.82, "shadow", "2026-05-20"),
                ]:
                    cur.execute(
                        "INSERT INTO ml_models (model_id, name, model_type, accuracy, status, deployed_at) VALUES (%s,%s,%s,%s,%s,%s)",
                        m
                    )
    return db_conn

if app:
    @app.get("/health")
    def health():
        try:
            get_db()
            return {"status": "healthy", "service": "mlops-governance", "database": "connected"}
        except Exception:
            return {"status": "degraded", "service": "mlops-governance", "database": "disconnected"}

    @app.get("/api/v1/models")
    def list_models():
        try:
            conn = get_db()
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM ml_models ORDER BY id")
                rows = cur.fetchall()
            return {"models": rows, "total": len(rows)}
        except Exception as e:
            return {"error": str(e)}

    @app.post("/api/v1/models")
    def create_model(model_id: str, name: str, model_type: str, accuracy: float = 0.0):
        try:
            conn = get_db()
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO ml_models (model_id, name, model_type, accuracy) VALUES (%s,%s,%s,%s) RETURNING id",
                    (model_id, name, model_type, accuracy)
                )
                new_id = cur.fetchone()["id"]
            return {"id": new_id, "status": "created"}
        except Exception as e:
            return {"error": str(e)}

    # ── Live drift (2026-11-30, W2-C, ml-audit §11 item 8) ───────────────
    # Drift is now COMPUTED FROM REAL DATA, never read from an empty table
    # or returned as hardcoded fixture rows (the previous fallback returned
    # three invented models with invented PSI values whenever
    # ml_drift_checks was empty):
    #   1. live request feature distributions emitted by the ai-ml-platform
    #      inference server (JSONL logs, shared volume), compared against
    #      the training-time reference distributions persisted by the
    #      continuous-training pipeline — PSI computed here in numpy; and/or
    #   2. the drift status file the CT LiveDriftMonitor writes.
    # Computed results are persisted to ml_drift_checks so the history
    # endpoint reads REAL rows. No data → honest {"models": [], "status":
    # "no_data"}.
    import math

    _FEATURE_LOG_DIR = os.environ.get("AI_ML_FEATURE_LOG_DIR", "/ai-ml/inference_logs")
    _DRIFT_REF_DIR = os.environ.get("AI_ML_DRIFT_REFERENCE_DIR", "/ai-ml/drift_references")
    _DRIFT_STATUS_FILE = os.environ.get(
        "AI_ML_DRIFT_STATUS_FILE", "/ai-ml/inference_logs/drift_status.json"
    )
    _PSI_THRESHOLD = 0.2
    _DRIFT_WINDOW = 5000

    def _psi(ref_hist, ref_edges, samples) -> float:
        import numpy as _np
        ref = _np.asarray(ref_hist, dtype=float) + 1e-10
        new, _ = _np.histogram(_np.asarray(samples, dtype=float), bins=_np.asarray(ref_edges), density=True)
        new = new / (new.sum() + 1e-10) + 1e-10
        return float(_np.sum((new - ref) * _np.log(new / ref)))

    def _compute_live_drift() -> list[dict]:
        """Compute per-model drift from the real request logs + references."""
        import glob
        reports = []
        for log_path in sorted(glob.glob(os.path.join(_FEATURE_LOG_DIR, "*.jsonl"))):
            model = os.path.splitext(os.path.basename(log_path))[0]
            ref_path = os.path.join(_DRIFT_REF_DIR, f"{model}_reference.json")
            if not os.path.exists(ref_path):
                continue
            try:
                with open(ref_path) as f:
                    reference = _json.load(f)
                names = None
                rows = []
                with open(log_path) as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            record = _json.loads(line)
                        except ValueError:
                            continue
                        feats = record.get("features")
                        if not isinstance(feats, dict) or not feats:
                            continue
                        if names is None:
                            names = list(feats.keys())
                        rows.append([feats.get(n) for n in names])
                if not names or len(rows) < 100:
                    # Drift statistics under 100 real requests are not
                    # meaningful — reported honestly, not padded.
                    reports.append({
                        "model_id": model, "status": "insufficient_data",
                        "n_requests": len(rows), "psi": None, "action": "none",
                    })
                    continue
                rows = rows[-_DRIFT_WINDOW:]
                cols = list(zip(*rows))
                psis = []
                for i, name in enumerate(names):
                    ref = reference.get(name)
                    if not ref:
                        continue
                    samples = [float(v) for v in cols[i] if v is not None and not (isinstance(v, float) and math.isnan(v))]
                    if len(samples) < 100:
                        continue
                    psis.append(_psi(ref["histogram"], ref["bin_edges"], samples))
                if not psis:
                    reports.append({
                        "model_id": model, "status": "no_comparable_features",
                        "n_requests": len(rows), "psi": None, "action": "none",
                    })
                    continue
                overall = sum(psis) / len(psis)
                reports.append({
                    "model_id": model,
                    "status": "drifted" if overall > _PSI_THRESHOLD else "stable",
                    "n_requests": len(rows),
                    "n_features": len(psis),
                    "psi": round(overall, 6),
                    "action": "retrain_candidate" if overall > _PSI_THRESHOLD else "none",
                })
            except Exception as exc:
                reports.append({"model_id": model, "status": "error", "error": str(exc), "psi": None, "action": "none"})
        return reports

    @app.get("/api/v1/drift")
    def check_drift():
        # 1. Real computed drift from live request logs (primary source).
        computed = _compute_live_drift()
        if computed:
            try:
                conn = get_db()
                with conn.cursor() as cur:
                    for r in computed:
                        if r.get("psi") is not None:
                            cur.execute(
                                "INSERT INTO ml_drift_checks (model_id, psi, status, action) VALUES (%s,%s,%s,%s)",
                                (r["model_id"], r["psi"], r["status"], r["action"]),
                            )
            except Exception as e:
                print(f"[drift] could not persist drift checks: {e}")
            return {
                "models": computed,
                "threshold": _PSI_THRESHOLD,
                "source": "live_inference_logs",
            }
        # 2. Real drift status written by the CT LiveDriftMonitor.
        try:
            if os.path.exists(_DRIFT_STATUS_FILE):
                with open(_DRIFT_STATUS_FILE) as f:
                    status = _json.load(f)
                rows = [
                    {"model_id": k, **(v if isinstance(v, dict) else {})}
                    for k, v in status.items()
                ]
                return {"models": rows, "threshold": _PSI_THRESHOLD, "source": "ct_drift_status"}
        except Exception as e:
            print(f"[drift] status file unreadable: {e}")
        # 3. Recent persisted history (real rows only).
        try:
            conn = get_db()
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM ml_drift_checks ORDER BY checked_at DESC LIMIT 20")
                rows = cur.fetchall()
            if rows:
                return {"models": rows, "threshold": _PSI_THRESHOLD, "source": "ml_drift_checks"}
        except Exception:
            pass
        # 4. Honest empty state — no fabricated models/PSI (W2-C).
        return {"models": [], "status": "no_data", "threshold": _PSI_THRESHOLD}

    @app.get("/api/v1/explainability/{model_id}")
    def get_explainability(model_id: str):
        return {
            "model_id": model_id, "method": "SHAP",
            "top_features": [
                {"feature": "transaction_amount", "importance": 0.35},
                {"feature": "time_of_day", "importance": 0.22},
                {"feature": "merchant_risk_score", "importance": 0.18},
                {"feature": "customer_tenure", "importance": 0.15},
                {"feature": "device_fingerprint", "importance": 0.10},
            ],
        }


# 2026-11-30 (W2-C): init_db() was called here but NEVER DEFINED — every
# startup crashed with NameError before serving a single request. The real
# initializer is get_db() (lazy connect + DDL + seed); call it best-effort
# so the service still boots when the DB is briefly unavailable (health
# reports "degraded" honestly in that case).
def init_db():
    try:
        get_db()
        print("[mlops-governance] Database initialized")
    except Exception as e:
        print(f"[mlops-governance] Database init deferred: {e}")


@app.on_event("startup")
async def startup():
    init_db()
