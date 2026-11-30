#!/usr/bin/env bash
# ─── InsurePortal Caddy Admin API helper ─────────────────────────────────────
# Manages the running Caddy edge via the Admin API (default :2019, loopback).
#
# Usage:
#   ./caddy-admin.sh status              - servers, CAs, upstream health
#   ./caddy-admin.sh reload [Caddyfile]  - validate + zero-downtime reload
#   ./caddy-admin.sh list-certs          - internal CA + upstream health
#   ./caddy-admin.sh metrics             - Prometheus metrics sample
#
# 2026-11-30 (W6): add-broker/remove-broker REMOVED. They POSTed routes to
# /config/apps/http/servers/insureportal/... but no server with that ID exists
# (Caddyfile-adapted servers are srv0, srv1, ...) so both commands failed with
# 404 as written. They are also unnecessary: broker onboarding is a TENANT
# REGISTRY operation (tenants.status=active) — the *.brokers.<domain> site +
# on-demand TLS ask endpoint (infra/caddy/tls-ask) covers new brokers with no
# Caddy change at all.
# renew-cert REMOVED: it POSTed to /pki/ca/local/certificates, which is not a
# renewal endpoint. Caddy auto-renews ACME certs at ~2/3 lifetime; to force
# re-issuance, delete the cert from storage (/data/.../certificates/) and
# reload — there is no admin "renew now" call. Don't fake one.
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

CADDY_ADMIN_URL="${CADDY_ADMIN_URL:-http://localhost:2019}"

# Colours
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

log_info()    { echo -e "${GREEN}[INFO]${NC} $*"; }
log_warn()    { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error()   { echo -e "${RED}[ERROR]${NC} $*" >&2; }

caddy_api() {
    local method="$1"; local path="$2"; local data="${3:-}"
    if [[ -n "$data" ]]; then
        curl -sf -X "$method" "${CADDY_ADMIN_URL}${path}" \
            -H "Content-Type: application/json" \
            -d "$data"
    else
        curl -sf -X "$method" "${CADDY_ADMIN_URL}${path}"
    fi
}

cmd_status() {
    log_info "Caddy status:"
    caddy_api GET /config/ | python3 -c "
import json,sys
cfg=json.load(sys.stdin)
apps=cfg.get('apps',{})
http=apps.get('http',{})
servers=http.get('servers',{})
print(f'  HTTP servers: {len(servers)}')
tls=apps.get('tls',{})
certs=tls.get('certificates',{})
print(f'  TLS certificate configs: {len(certs)}')
" 2>/dev/null || echo "  (Could not parse config)"
    echo ""
    log_info "Upstream health:"
    caddy_api GET /reverse_proxy/upstreams 2>/dev/null | \
        python3 -c "import json,sys; ups=json.load(sys.stdin); [print(f'  Upstream: {u[\"dial\"]} healthy={u.get(\"healthy\",\"?\")}') for u in ups]" \
        2>/dev/null || echo "  (No upstream data)"
}

cmd_reload() {
    log_info "Reloading Caddy configuration..."
    local caddyfile="${1:-/etc/caddy/Caddyfile}"
    if [[ ! -f "$caddyfile" ]]; then
        log_error "Caddyfile not found: $caddyfile"
        exit 1
    fi
    # Validate first — requires the caddy binary locally; if this host only
    # has the container, run: docker exec insureportal-caddy caddy validate ...
    if command -v caddy >/dev/null 2>&1; then
        if ! caddy validate --config "$caddyfile" --adapter caddyfile 2>&1; then
            log_error "Caddyfile validation failed"
            exit 1
        fi
        log_info "Caddyfile is valid"
        if caddy_api POST /load "$(caddy adapt --config "$caddyfile" --adapter caddyfile 2>/dev/null)"; then
            log_info "Caddy reloaded successfully (zero downtime)"
        else
            log_error "Reload failed"
            exit 1
        fi
    else
        log_error "caddy binary not found on this host; validate+adapt skipped."
        log_error "Use: docker exec insureportal-caddy caddy validate --config /etc/caddy/Caddyfile"
        exit 1
    fi
}

cmd_list_certs() {
    log_info "Upstream health (proxy targets):"
    caddy_api GET /reverse_proxy/upstreams 2>/dev/null | \
        python3 -c "
import json,sys
ups=json.load(sys.stdin)
for u in ups:
    healthy = 'ok' if u.get('healthy') else 'DOWN'
    print(f'  [{healthy}] {u[\"dial\"]} (requests={u.get(\"num_requests\",0)})')
" 2>/dev/null || echo "  (No upstream data)"
    echo ""
    # 2026-11-30 (W6): the internal-CA printout was removed with the pki block
    # (no internal CA is provisioned anymore — see Caddyfile header).
    log_info "Managed certs on disk (container): docker exec insureportal-caddy ls /data/caddy/certificates/"
}

cmd_metrics() {
    log_info "Fetching Prometheus metrics from Caddy admin API..."
    curl -sf "${CADDY_ADMIN_URL}/metrics" | grep -E "^caddy_" | head -30
}

# ── Main ──────────────────────────────────────────────────────────────────────
CMD="${1:-status}"
shift || true

case "$CMD" in
    status)         cmd_status ;;
    reload)         cmd_reload "$@" ;;
    list-certs)     cmd_list_certs ;;
    metrics)        cmd_metrics ;;
    *)
        echo "Usage: $0 {status|reload|list-certs|metrics}"
        exit 1
        ;;
esac
