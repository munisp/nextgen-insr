#!/usr/bin/env python3
"""Unit tests for the Caddy on-demand-TLS ask endpoint (W6, 2026-11-30).

Runs with the Python standard library only (no psycopg, no DB):
    python3 -m unittest discover -s infra/caddy/tls-ask -v
The registry is injected as an in-memory fake; HTTP is exercised through a
real loopback AskServer so the wire contract (2xx authorizes, everything
else denies) is tested, not just the pure functions.
"""

import threading
import time
import unittest
import urllib.error
import urllib.request

import app


class FakeRegistry(app.RegistryChecker):
    """In-memory tenant registry: {slug: status}, {custom_domain: status}."""

    def __init__(self, tenants=None, custom_domains=None, fail=False):
        self.tenants = tenants or {}
        self.custom_domains = custom_domains or {}
        self.fail = fail

    def tenant_status_for_slug(self, slug):
        if self.fail:
            raise RuntimeError("db down")
        return self.tenants.get(slug)

    def tenant_status_for_custom_domain(self, domain):
        if self.fail:
            raise RuntimeError("db down")
        return self.custom_domains.get(domain)


class PureFunctionTests(unittest.TestCase):
    def test_normalize_domain(self):
        self.assertEqual(app.normalize_domain("Acme.Brokers.Example.NG."),
                         "acme.brokers.example.ng")
        self.assertIsNone(app.normalize_domain(""))
        self.assertIsNone(app.normalize_domain("bad_domain!.ng"))
        self.assertIsNone(app.normalize_domain("-lead.ng"))
        self.assertIsNone(app.normalize_domain("a" * 254))

    def test_broker_slug_for(self):
        base = "insureportal.ng"
        self.assertEqual(
            app.broker_slug_for("acme.brokers.insureportal.ng", base), "acme")
        self.assertIsNone(
            app.broker_slug_for("a.b.brokers.insureportal.ng", base))
        self.assertIsNone(
            app.broker_slug_for("brokers.insureportal.ng", base))
        self.assertIsNone(app.broker_slug_for("acme.insureportal.ng", base))
        self.assertIsNone(
            app.broker_slug_for("acme.brokers.evil.com", base))
        self.assertIsNone(
            app.broker_slug_for("bad_slug.brokers.insureportal.ng", base))

    def test_is_authorized_active_only(self):
        reg = FakeRegistry(
            tenants={"acme": "active", "trialco": "trial",
                     "oldco": "suspended", "goneco": "churned"},
            custom_domains={"portal.acme.ng": "active",
                            "draft.tenant.ng": "trial"},
        )
        base = "insureportal.ng"
        self.assertTrue(app.is_authorized(
            "acme.brokers.insureportal.ng", reg, base))
        self.assertFalse(app.is_authorized(
            "trialco.brokers.insureportal.ng", reg, base))
        self.assertFalse(app.is_authorized(
            "oldco.brokers.insureportal.ng", reg, base))
        self.assertFalse(app.is_authorized(
            "unknown.brokers.insureportal.ng", reg, base))
        self.assertTrue(app.is_authorized("portal.acme.ng", reg, base))
        self.assertFalse(app.is_authorized("draft.tenant.ng", reg, base))
        self.assertFalse(app.is_authorized("evil.example.com", reg, base))


class WireTests(unittest.TestCase):
    """Exercise the real HTTP contract Caddy depends on."""

    @classmethod
    def setUpClass(cls):
        cls.registry = FakeRegistry(
            tenants={"acme": "active", "trialco": "trial"},
            custom_domains={"portal.acme.ng": "active"},
        )
        cls.server = app.AskServer(("127.0.0.1", 0), cls.registry,
                                   "insureportal.ng")
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever,
                                      daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def _status(self, path):
        url = f"http://127.0.0.1:{self.port}{path}"
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            return e.code

    def test_healthz(self):
        self.assertEqual(self._status("/healthz"), 200)

    def test_known_active_broker_host_200(self):
        self.assertEqual(
            self._status("/ask?domain=acme.brokers.insureportal.ng"), 200)

    def test_unknown_broker_host_denied(self):
        self.assertEqual(
            self._status("/ask?domain=nobody.brokers.insureportal.ng"), 403)

    def test_inactive_tenant_denied(self):
        self.assertEqual(
            self._status("/ask?domain=trialco.brokers.insureportal.ng"), 403)

    def test_custom_domain_200(self):
        self.assertEqual(self._status("/ask?domain=portal.acme.ng"), 200)

    def test_arbitrary_domain_denied(self):
        self.assertEqual(self._status("/ask?domain=evil.example.com"), 403)

    def test_missing_and_invalid_domain_denied(self):
        self.assertEqual(self._status("/ask"), 403)
        self.assertEqual(self._status("/ask?domain=not_a_domain!"), 403)

    def test_wrong_path_404(self):
        self.assertEqual(self._status("/nope"), 404)

    def test_registry_error_fails_closed_5xx(self):
        # Use a fresh active tenant whose answer is NOT in the positive cache:
        # cached positives are intentionally honored for their TTL (bounded
        # staleness, see app.py docstring), but an uncached lookup during a
        # registry outage must fail closed (non-2xx => Caddy denies).
        self.registry.tenants["freshco"] = "active"
        self.registry.fail = True
        try:
            self.assertEqual(
                self._status("/ask?domain=freshco.brokers.insureportal.ng"),
                503)
        finally:
            self.registry.fail = False

    def test_unconfigured_registry_fails_closed(self):
        srv = app.AskServer(("127.0.0.1", 0), None, "insureportal.ng")
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            url = ("http://127.0.0.1:%d/ask?domain=acme.brokers."
                   "insureportal.ng" % srv.server_address[1])
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(url, timeout=5)
            self.assertEqual(ctx.exception.code, 503)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_rate_limit_returns_429_and_denies(self):
        srv = app.AskServer(("127.0.0.1", 0), self.registry,
                            "insureportal.ng")
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        # shrink the global bucket so the test is fast
        srv.global_bucket = app.TokenBucket(3)
        port = srv.server_address[1]
        codes = []
        try:
            for _ in range(6):
                try:
                    with urllib.request.urlopen(
                            f"http://127.0.0.1:{port}/healthz", timeout=5):
                        codes.append(200)
                except urllib.error.HTTPError as e:
                    codes.append(e.code)
            # healthz is not rate limited; exercise /ask instead
            codes = []
            for _ in range(6):
                codes.append(self._status_on(
                    port, "/ask?domain=acme.brokers.insureportal.ng"))
            self.assertIn(429, codes)
        finally:
            srv.shutdown()
            srv.server_close()

    def _status_on(self, port, path):
        try:
            with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}{path}", timeout=5) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            return e.code


class TokenBucketTests(unittest.TestCase):
    def test_bucket_refills(self):
        b = app.TokenBucket(60)  # 1/sec
        self.assertTrue(b.allow())
        b2 = app.TokenBucket(1)  # 1/min, capacity 1
        self.assertTrue(b2.allow())
        self.assertFalse(b2.allow())
        time.sleep(0.01)
        self.assertFalse(b2.allow())


if __name__ == "__main__":
    unittest.main()
