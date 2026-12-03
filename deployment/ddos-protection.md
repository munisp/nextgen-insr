# DDoS Edge Protection — 2026-12-04 (W34, security P1 #18)

The posture audit found no edge DDoS protection in front of the platform.
This document is the operator runbook for the two supported configurations;
the nginx rate/connection limits below are applied in
`deployment/nginx/nginx.conf` (in-repo, active at the ingress tier).

## Option A — Cloudflare (recommended for the Nigeria launch)

1. Onboard the domain to Cloudflare (proxied, orange-cloud) — L3/L4/L7
   absorption is automatic on the proxy tier.
2. Security → WAF: enable the **OWASP Managed Ruleset** + **Cloudflare
   Managed Ruleset** (complements ModSecurity CRS in P2 #27).
3. Security → DDoS: deploy the managed HTTP DDoS ruleset (default
   sensitivity) — no tuning needed for launch.
4. Security → Bots: Bot Fight Mode ON for the public advisor/quote
   endpoints (unauth LLM spend protection, ties to A4 audit finding).
5. SSL/TLS: Full (strict); enable **Authenticated Origin Pulls** and lock
   the origin firewall to Cloudflare IP ranges only
   (https://www.cloudflare.com/ips/ — allowlist at the k8s LB).

## Option B — AWS Shield Standard + WAF

Shield Standard is automatic on ALB/CloudFront. Add an AWS WAF WebACL with:
`AWSManagedRulesCommonRuleSet`, `AWSManagedRulesKnownBadInputsRuleSet`,
`AWSManagedRulesAmazonIpReputationList`, and a rate-based rule
(2000 req/5min/IP) in front of the ALB.

## In-repo ingress limits (active regardless of option)

`deployment/nginx/nginx.conf` carries `limit_req_zone` /
`limit_conn_zone` — the last line of defense if the edge is bypassed.
