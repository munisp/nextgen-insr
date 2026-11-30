# ─── InsurePortal OPTIONAL custom Caddy build ────────────────────────────────
# 2026-11-30 (W6): NOT the default. The default runtime is the stock
# `caddy:2` image (see infra/caddy/docker-compose.caddy.yml) — the previous
# 6-plugin build (caddy-ratelimit, caddy-security, transform-encoder,
# maxmind-geo, crowdsec bouncer, caddy-dns/cloudflare) duplicated APISIX/WAF
# concerns and was a supply-chain burden (caddy-integration.md §3.2 item 5,
# §6 item 7). caddy-security config (config/security.json) was deleted with
# it; browser SSO runs through the oauth2-proxy sidecar instead.
#
# Build this image ONLY if you need one of:
#   * caddy-dns/cloudflare — DNS-01 ACME (e.g. one wildcard
#     *.brokers.<domain> cert INSTEAD of on-demand TLS). Requires CF API
#     token via env; do NOT put tokens in the Caddyfile.
#   * ueffel/caddy-brotli — brotli response encoding (pure-Go, no cgo).
#     Stock caddy:2 registers only gzip and zstd (`encode ... br ...` fails
#     `caddy validate` on stock; verified 2026-11-30 against caddy 2.9.1).
#
# If you build with caddy-brotli you may add `br` back to the `encode`
# directives in ../Caddyfile.
#
# Stage 1: build with xcaddy
FROM caddy:2.9.1-builder AS builder

RUN xcaddy build \
    --with github.com/caddy-dns/cloudflare \
    --with github.com/ueffel/caddy-brotli

# Stage 2: runtime (same base as stock)
FROM caddy:2.9.1-alpine

COPY --from=builder /usr/bin/caddy /usr/bin/caddy

# 2026-11-30 (W6): dropped `COPY certs/ ...` (the directory was never in the
# repo — the build failed as written) and the `caddy validate` HEALTHCHECK
# (re-parsing the file proves nothing about liveness). Real probe: admin API.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://127.0.0.1:2019/config/ >/dev/null 2>&1 || exit 1

CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
