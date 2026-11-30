# Caddy Edge Runbook — InsurePortal (Topology A)

**Date:** 2026-11-30 (W6) · **Scope:** `infra/caddy/**`, `infra/helm/caddy/**` · **Evidence:** `caddy-integration.md` (2026-11-29 audit)

---

## 1. Topology

```
Internet
   │  80 (ACME + redirect) · 443/TCP (HTTPS) · 443/UDP (HTTP/3)
   ▼
Caddy  (stock caddy:2.9.1-alpine)
   • automatic HTTPS (Let's Encrypt ⇄ ZeroSSL failover)
   • on-demand TLS for <slug>.brokers.<domain>  — gated by the ask endpoint
   • HTTP/3 (QUIC), zstd/gzip encoding, security headers
   • browser SSO for grafana.<domain> via oauth2-proxy → Keycloak
   │
   ▼  reverse_proxy apisix:9080
APISIX  • routing, jwt-auth / openid-connect / authz-keycloak
        • limit-* rate limiting  • open-appsec WAF attachment
   ▼
microservices
```

## 2. What Caddy does — and does NOT do

| Caddy DOES | Caddy does NOT |
|---|---|
| ACME cert lifecycle (issuance, renewal, dual-CA failover, OCSP) | **WAF** — no official open-appsec Caddy module exists (supported attachments: NGINX/Kong/KongLua/APISIX/Envoy). The WAF stays on APISIX; every request traverses it. |
| On-demand TLS for broker sub-domains | API authn/z — Bearer/JWT validation stays on APISIX `jwt-auth` |
| HTTP/3 (QUIC) | API rate limiting — APISIX `limit-*` (the caddy-ratelimit plugin was dropped with the custom build) |
| zstd/gzip compression at the edge | mTLS service mesh (rejected, audit §4.2), L4 proxying (rejected, `caddy-l4` is experimental) |
| forward_auth for **browser consoles** (grafana) via oauth2-proxy → Keycloak | |

**Known audit correction (2026-11-30, verified by `caddy validate` on stock 2.9.1):** the audit claimed brotli is "built into the standard binary". It is not — stock Caddy registers only `gzip` and `zstd`; `encode ... br ...` fails validation (`http.encoders.br module not registered`). The shipped Caddyfile uses `encode zstd gzip`. If brotli is a hard requirement, build the OPTIONAL image in `infra/caddy/Dockerfile` (adds `ueffel/caddy-brotli`, pure-Go) and add `br` back.

**Never reintroduce:** any open-appsec `forward_auth`/module in the Caddyfile (the pre-W1-I "standalone-http-check" integration was fabricated and silently disabled WAF coverage), the unofficial `580132/caddy-openappsec` module (single-author, experimental), `interval`/`burst` in `on_demand_tls` (deprecated — current Caddy docs say remove them), secrets in the Caddyfile.

## 3. Certificate issuance flow

**Managed hostnames** (apex, `www.`, `auth.`, `grafana.`, `ussd.`, `analytics.`, `*.brokers.` route): Caddy obtains certs via ACME HTTP-01/TLS-ALPN-01 on first request, renews at ~2/3 lifetime, stores under `/data` (volume `caddy_data` / PVC `…-data`). Dual-CA failover (Let's Encrypt → ZeroSSL) is stock behavior; no `acme_ca` pinning.

**Broker sub-domains (`<slug>.brokers.<domain>`) — on-demand TLS:**
1. First TLS handshake for a new SNI host hits the `*.brokers.<domain>` site (`tls { on_demand }`).
2. Caddy GETs `CADDY_TLS_ASK_URL` + `?domain=<host>` (default `http://caddy-tls-ask:8077/ask`).
3. `2xx` → issuance proceeds; **anything else → handshake aborted, no cert** (fail-closed).
4. The ask service authorizes against the tenant registry (read-only Postgres):
   - `<slug>.brokers.<BASE_DOMAIN>` → `tenants.slug = <slug>` **and** `tenants.status = 'active'`
   - other hosts → exact `tenant_branding."customDomain"` match with `"isLive" = true` and the owning tenant active
5. Ask service guardrails: per-source token bucket (default 30/min) + global bucket (120/min) → `429`; positive decisions cached 60 s (denials never cached); every decision is logged as JSON (`ask-decision {...}`); DB down/unconfigured → `503` (deny). Cached positives are honored for their TTL even during a later DB outage (bounded staleness for known-good hosts).

**Cert storage on k8s:** one PVC per replica. With `replicaCount > 1` two pods can race ACME issuance and certs are not shared — keep `replicaCount: 1` (chart default) or add a shared Caddy storage module before scaling.

## 4. Ask endpoint contract (for operators)

| | |
|---|---|
| Called by | Caddy `on_demand_tls { ask <url> }` — GET only |
| Request | `GET /ask?domain=<host>` |
| Authorize | HTTP `200` (body `ok`) |
| Deny | any non-2xx — `403` unknown/inactive/invalid, `429` rate-limited, `503` registry unavailable/unconfigured |
| Liveness | `GET /healthz` → `200` |
| Source | `infra/caddy/tls-ask/app.py` (unit tests: `test_app.py`, stdlib-only) |
| Env | `DATABASE_URL` (required, use a **read-only** role with SELECT on `tenants`, `tenant_branding`), `BASE_DOMAIN`, `ASK_PORT` (8077), `ASK_RATE_PER_SOURCE_PER_MIN`, `ASK_RATE_GLOBAL_PER_MIN`, `ASK_POSITIVE_CACHE_TTL_SECONDS`, `LOG_LEVEL` |

**Broker onboarding requires no Caddy change:** set the tenant to `active` in the registry; the first handshake gets a cert. Suspension (`suspended`/`churned`/`trial`) stops NEW issuance within the positive-cache TTL (default 60s — a cached allow can authorize one more issuance until expiry); already-issued certs remain valid until expiry — revoke by removing the tenant's DNS or blocking at APISIX if faster cutoff is needed.

## 5. Deploy

### 5.1 Compose (single VPS)

```bash
# Prereqs (env or .env — NEVER commit real values; REPLACE_ME_* sentinels fail fast):
#   INSUREPORTAL_DOMAIN, CADDY_ACME_EMAIL,
#   KEYCLOAK_CADDY_CLIENT_SECRET, OAUTH2_PROXY_COOKIE_SECRET,
#   CADDY_TLS_ASK_DATABASE_URL (read-only DSN)
docker compose -f docker-compose.production.yml -f infra/caddy/docker-compose.caddy.yml \
  --profile edge up -d
```

The override adds three services on the production networks: `caddy` (80/443/443udp + `127.0.0.1:2019` admin), `caddy-tls-ask`, `keycloak-auth-proxy` (oauth2-proxy v7.7.1, Redis session store, no published ports).

**Port ownership:** the legacy `nginx`+`certbot` `gateway` profile in `docker-compose.production.yml` still binds 80/443. Run **either** `--profile gateway` **or** `--profile edge`, never both. Retire the gateway profile after cutover.

**Host port 8080:** the keycloak/openappsec-agent collision was already resolved in base (2026-11-29, W1-I) — the agent no longer publishes a host port; it is internal-only on `insureportal-infra`. Verified 2026-11-30 against `docker-compose.production.yml` (keycloak `${KEYCLOAK_PORT:-8080}:8080` is now the sole 8080 publisher).

### 5.2 Kubernetes (Helm)

```bash
kubectl create secret generic caddy-tls-ask-db -n insureportal \
  --from-literal=DATABASE_URL='postgres://<ro-user>:<pwd>@postgres:5432/insureportal'
helm upgrade --install caddy infra/helm/caddy -n insureportal \
  --set-file caddyfile=infra/caddy/Caddyfile
```

Renders: Deployment (caddy) + PVC + ConfigMap (Caddyfile) + LoadBalancer Service (80/443/443udp) + ClusterIP admin Service + PDB + tls-ask Deployment/Service. K8s note: cert-manager + `ApisixTls` still works; running both is fine (Caddy covers its own hostnames). One TLS story argues for the chart; either is defensible.

**Keycloak client:** import `infra/caddy/config/keycloak-caddy-client.json` into the `insureportal` realm and set the real secret (`secret` is a `REPLACE_ME_*` sentinel). The OAuth2 callback is `https://grafana.<domain>/oauth2/callback` — if you protect additional consoles, add their callback URIs to the client.

## 6. Verify

```bash
caddy validate --config infra/caddy/Caddyfile --adapter caddyfile   # must say "Valid configuration"
curl -sf http://127.0.0.1:2019/config/ >/dev/null && echo admin-up  # liveness
curl -s 'http://127.0.0.1:8077/healthz'                             # ask liveness
docker logs insureportal-caddy-tls-ask | grep ask-decision          # issuance decisions
curl -s http://127.0.0.1:2019/metrics | grep ^caddy_                # Prometheus metrics
python3 -m unittest discover -s infra/caddy/tls-ask -v              # ask unit tests
```

## 7. Rollback

**Compose:** `docker compose ... --profile edge down` (or `stop caddy caddy-tls-ask keycloak-auth-proxy`), then bring the legacy `gateway` profile (nginx+certbot) back up; DNS never changed (same host IPs). Certs in `caddy_data` are preserved if you re-adopt later; delete the volume to start clean.

**Kubernetes:** `helm uninstall caddy -n insureportal` and re-point the LoadBalancer/DNS at the APISIX service (cert-manager/`ApisixTls` path was never removed). The `caddy-tls-ask-db` secret and `-data` PVC are left behind — delete manually if retiring for good.

**Ask-endpoint outage is safe:** on-demand issuance stops (new broker hosts fail their handshake) but existing certs keep serving. Managed (non-on-demand) hostnames are unaffected.
