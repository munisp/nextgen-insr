#!/usr/bin/env bash
# 2026-12-04 (W35-P2 #33): assert the DMARC record stays at p=reject.
# Weekly CI cron. Fails LOUD on missing record or policy downgrade.
set -euo pipefail
DOMAIN="${1:-aginsuranceplc.com}"
record="$(dig +short TXT "_dmarc.${DOMAIN}" | tr -d '"' || true)"
if [[ -z "${record}" ]]; then
  echo "DMARC CHECK FAILED: no _dmarc TXT record for ${DOMAIN}" >&2
  exit 1
fi
if ! grep -q "p=reject" <<< "${record}"; then
  echo "DMARC CHECK FAILED: policy is not p=reject -> ${record}" >&2
  exit 1
fi
echo "DMARC OK: ${record}"
