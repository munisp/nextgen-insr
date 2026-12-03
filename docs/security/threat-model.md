# Threat Model — nextgen-insr platform (2026-12-04, W35-P2 #40)

STRIDE-per-surface summary. Full workshop notes live with the security
posture document (stage5/security-posture.md); this is the maintained index.

## Assets
Premium ledger (TigerBeetle double-entry), member PII (NIN/BVN encrypted at
rest), payout rails (NIP/wallet), partner API keys, model artifacts, public
trust record (claims dashboard integrity).

## Surfaces & primary threats
| Surface | STRIDE | Primary mitigations (wave) |
|---|---|---|
| Public quote/bind API | S, D, E | zod strict inputs (W30), Permify fail-closed (W20/W30), rate limits Redis-distributed (W34), pre-bind verification gate (W33) |
| Payout path | T, R, E | TB double-entry + idempotency registry (W22/W33), tri-lock (W33), maker-checker >₦100k, loud-stuck conflicts (W33) |
| Member PII | I | envelope encryption, pino ~35-path redaction (W34), NDPA lawful-basis register |
| Partner API | S, E | API-key scopes + sandbox isolation (Q-wave), delegated bind authority per product (W34), partner concentration cap (W35) |
| LLM advisor | T, I | output moderation: leak/guarantee patterns, catalog intersection (W34) |
| Journey safe-fetch | SSRF | env-derived origin allowlist, cloud-metadata blocklist (W34) |
| CI/CD supply chain | T | SHA-pinned actions (W30), cosign keyless signing (W34), Checkov/Grype/Syft/trufflehog (W35) |
| Cluster runtime | E, D | default-deny NetworkPolicy, OPA Gatekeeper, Falco, PSS restricted (W34/W35) |
| Fraud rings | (business) | fraud graph ring-required ≥₦1M, photo authenticity flag, agent velocity suspension (W33), seeded-fraud harness gate (W35) |

## Trust boundaries
Internet → ingress (WAF/ModSecurity) → gateway → service mesh → data tier
(Postgres/TB/Redis/Kafka — data-services egress only). CI → registry →
cluster (signed images only).

## Standing rules
- Fail-closed for funds, authz, identity. No mock on any production path.
- Every new surface gets a row here in the same PR that ships it.
