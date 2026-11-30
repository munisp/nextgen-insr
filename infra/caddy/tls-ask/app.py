#!/usr/bin/env python3
"""InsurePortal Caddy On-Demand-TLS ask endpoint.

2026-11-30 (W6): implements the REAL authorization check behind Caddy's
`on_demand_tls { ask <url> }` (Caddy docs: on-demand TLS "must be both
enabled and restricted"; 2xx = issue, anything else = handshake aborted).

Contract (what Caddy expects):
  GET /ask?domain=<host>  -> 200 "ok" authorizes issuance.
                             Any other status denies (fail-closed).
  GET /healthz            -> 200 liveness (compose/k8s probes).

Authorization source of truth = the platform tenant/domain registry
(PostgreSQL, READ-ONLY):
  * <slug>.brokers.<BASE_DOMAIN>  -> tenants.slug exists AND
    tenants.status = 'active'  (drizzle/schema.ts: tenants, tenant_status
    enum = trial|active|suspended|churned)
  * any other host                -> tenant_branding."customDomain" exact
    match AND tenant_branding."isLive" = true AND owning tenant is active
    (drizzle/schema.ts: tenant_branding)
Everything else is denied. DB unreachable/misconfigured -> 503 (still a
deny for Caddy — fail-closed by construction).

Rate limiting (abuse control; Caddy's deprecated interval/burst limiter is
intentionally unused per current Caddy docs):
  * per-source token bucket (default 30/min) and a global bucket
    (default 120/min); over-limit -> 429 (also a deny).
Positive decisions are cached briefly (default 60s) so mass handshake
retries don't hammer the DB; denials are NOT cached so a newly-activated
tenant can get a cert immediately. Cached positives ARE honored for their
TTL even if the registry later errors — bounded staleness for known-good
hosts; fail-closed applies to every uncached lookup.

No credentials are stored here; the DSN comes from DATABASE_URL
(compose/k8s secret). Use a read-only DB role.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

LOG = logging.getLogger("tls-ask")

# ── Configuration (env) ─────────────────────────────────────────────────────
BASE_DOMAIN = os.environ.get("BASE_DOMAIN", "insureportal.ng").strip().lower()
LISTEN_PORT = int(os.environ.get("ASK_PORT", "8077"))
DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
PER_SOURCE_RATE = float(os.environ.get("ASK_RATE_PER_SOURCE_PER_MIN", "30"))
GLOBAL_RATE = float(os.environ.get("ASK_RATE_GLOBAL_PER_MIN", "120"))
POSITIVE_CACHE_TTL = float(os.environ.get("ASK_POSITIVE_CACHE_TTL_SECONDS", "60"))

_MAX_DOMAIN_LEN = 253
# DNS label per RFC 1034/1123; slug segment of a broker portal hostname.
_LABEL_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
_DOMAIN_RE = re.compile(
    r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$"
)

# Queries match drizzle/schema.ts exactly (camelCase quoted column names).
_SQL_BROKER_SLUG = 'SELECT status FROM tenants WHERE slug = %s'
_SQL_CUSTOM_DOMAIN = (
    'SELECT t.status FROM tenant_branding tb '
    'JOIN tenants t ON t.id = tb."tenantId" '
    'WHERE tb."customDomain" = %s AND tb."isLive" = true'
)


def normalize_domain(raw: str) -> str | None:
    """Return a canonical lower-case FQDN or None if syntactically invalid."""
    if not raw:
        return None
    d = raw.strip().lower().rstrip(".")
    if len(d) > _MAX_DOMAIN_LEN or not _DOMAIN_RE.match(d):
        return None
    return d


def broker_slug_for(domain: str, base_domain: str) -> str | None:
    """Return the broker slug iff domain is exactly <slug>.brokers.<base>."""
    suffix = ".brokers." + base_domain
    if not domain.endswith(suffix):
        return None
    slug = domain[: -len(suffix)]
    if not slug or "." in slug:  # single label only — no nested subdomains
        return None
    return slug if _LABEL_RE.match(slug) else None


class TokenBucket:
    """Simple thread-safe token bucket (rate = tokens per minute)."""

    def __init__(self, rate_per_min: float):
        self.rate_per_sec = rate_per_min / 60.0
        self.capacity = max(1.0, rate_per_min)
        self.tokens = self.capacity
        self.updated = time.monotonic()
        self.lock = threading.Lock()

    def allow(self) -> bool:
        with self.lock:
            now = time.monotonic()
            self.tokens = min(
                self.capacity, self.tokens + (now - self.updated) * self.rate_per_sec
            )
            self.updated = now
            if self.tokens >= 1.0:
                self.tokens -= 1.0
                return True
            return False


class RegistryChecker:
    """Authorization lookup interface (injectable for tests)."""

    def tenant_status_for_slug(self, slug: str) -> str | None:
        raise NotImplementedError

    def tenant_status_for_custom_domain(self, domain: str) -> str | None:
        raise NotImplementedError


class PostgresChecker(RegistryChecker):
    """Read-only checks against the tenant registry (psycopg v3)."""

    def __init__(self, dsn: str):
        import psycopg  # imported lazily: unit tests need no driver

        self._psycopg = psycopg
        self._dsn = dsn

    def _query_status(self, sql: str, key: str) -> str | None:
        # Fresh short-lived connection per lookup: Caddy asks rarely (only on
        # first handshake per hostname) and this keeps failure modes simple.
        with self._psycopg.connect(self._dsn, connect_timeout=3) as conn:
            with conn.cursor() as cur:
                cur.execute(sql, (key,))
                row = cur.fetchone()
        return row[0] if row else None

    def tenant_status_for_slug(self, slug: str) -> str | None:
        return self._query_status(_SQL_BROKER_SLUG, slug)

    def tenant_status_for_custom_domain(self, domain: str) -> str | None:
        return self._query_status(_SQL_CUSTOM_DOMAIN, domain)


def is_authorized(domain: str, checker: RegistryChecker, base_domain: str) -> bool:
    """Core decision: True only for a registered, ACTIVE tenant hostname."""
    slug = broker_slug_for(domain, base_domain)
    if slug is not None:
        return checker.tenant_status_for_slug(slug) == "active"
    return checker.tenant_status_for_custom_domain(domain) == "active"


class AskHandler(BaseHTTPRequestHandler):
    server_version = "insureportal-tls-ask/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # route access logs through logging
        LOG.info("access " + fmt, *args)

    # ── helpers ──────────────────────────────────────────────────────────
    def _reply(self, status: int, body: str, extra_headers=None):
        payload = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(payload)

    def _decision_log(self, domain, verdict, reason):
        LOG.info(
            "ask-decision %s",
            json.dumps(
                {"domain": domain, "verdict": verdict, "reason": reason},
                separators=(",", ":"),
            ),
        )

    # ── endpoints ────────────────────────────────────────────────────────
    def do_GET(self):  # noqa: N802 (stdlib handler name)
        parsed = urlparse(self.path)
        if parsed.path == "/healthz":
            self._reply(HTTPStatus.OK, "ok")
            return
        if parsed.path != "/ask":
            self._reply(HTTPStatus.NOT_FOUND, "not found")
            return

        server = self.server  # AskServer
        # Rate limits first — a flooded ask endpoint must not reach the DB.
        source = self.client_address[0]
        if not server.global_bucket.allow() or not server.bucket_for(source).allow():
            self._decision_log(None, "deny", "rate-limited")
            self._reply(
                HTTPStatus.TOO_MANY_REQUESTS,
                "rate limited",
                {"Retry-After": "10"},
            )
            return

        raw = parse_qs(parsed.query).get("domain", [""])[0]
        domain = normalize_domain(raw)
        if domain is None:
            self._decision_log(raw[:64], "deny", "invalid-domain")
            self._reply(HTTPStatus.FORBIDDEN, "denied")
            return

        cached = server.cache_get(domain)
        if cached is not None:
            self._decision_log(domain, "allow", "cache-hit")
            self._reply(HTTPStatus.OK, "ok")
            return

        checker = server.checker
        if checker is None:
            # No registry configured -> fail CLOSED (never issue on guesses).
            self._decision_log(domain, "deny", "registry-unconfigured")
            self._reply(HTTPStatus.SERVICE_UNAVAILABLE, "registry unavailable")
            return

        try:
            allowed = is_authorized(domain, checker, server.base_domain)
        except Exception as exc:  # DB down etc. -> fail closed
            self._decision_log(domain, "deny", f"registry-error:{type(exc).__name__}")
            self._reply(HTTPStatus.SERVICE_UNAVAILABLE, "registry unavailable")
            return

        if allowed:
            server.cache_put(domain)
            self._decision_log(domain, "allow", "registry-active-tenant")
            self._reply(HTTPStatus.OK, "ok")
        else:
            self._decision_log(domain, "deny", "unknown-or-inactive-domain")
            self._reply(HTTPStatus.FORBIDDEN, "denied")

    # Caddy only ever GETs; make other verbs explicit denials, not 501s.
    def do_POST(self):  # noqa: N802
        self._reply(HTTPStatus.METHOD_NOT_ALLOWED, "denied")

    do_PUT = do_DELETE = do_PATCH = do_POST


class AskServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, addr, checker: RegistryChecker | None, base_domain: str):
        super().__init__(addr, AskHandler)
        self.checker = checker
        self.base_domain = base_domain
        self.global_bucket = TokenBucket(GLOBAL_RATE)
        self._buckets: dict[str, TokenBucket] = {}
        self._buckets_lock = threading.Lock()
        self._cache: dict[str, float] = {}
        self._cache_lock = threading.Lock()

    def bucket_for(self, source: str) -> TokenBucket:
        with self._buckets_lock:
            b = self._buckets.get(source)
            if b is None:
                if len(self._buckets) >= 10000:  # bound memory under spoofing
                    b = TokenBucket(0.0)  # throwaway that never refills
                    b.tokens = 0.0
                    return b
                b = self._buckets[source] = TokenBucket(PER_SOURCE_RATE)
            return b

    def cache_get(self, domain: str) -> bool | None:
        with self._cache_lock:
            exp = self._cache.get(domain)
            if exp is None:
                return None
            if exp < time.monotonic():
                del self._cache[domain]
                return None
            return True

    def cache_put(self, domain: str):
        with self._cache_lock:
            if len(self._cache) >= 50000:  # bound memory
                self._cache.clear()
            self._cache[domain] = time.monotonic() + POSITIVE_CACHE_TTL


def main() -> int:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
        stream=sys.stdout,
    )
    checker: RegistryChecker | None = None
    if DATABASE_URL:
        checker = PostgresChecker(DATABASE_URL)
        LOG.info("registry: postgres (read-only tenant lookup)")
    else:
        LOG.warning(
            "DATABASE_URL unset — running FAIL-CLOSED: every ask is denied"
        )
    server = AskServer(("0.0.0.0", LISTEN_PORT), checker, BASE_DOMAIN)
    LOG.info(
        "tls-ask listening on :%d base_domain=%s per_source=%s/min global=%s/min",
        LISTEN_PORT, BASE_DOMAIN, PER_SOURCE_RATE, GLOBAL_RATE,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
