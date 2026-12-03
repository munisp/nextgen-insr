# Phishing Simulation Programme (W35-P2 #32)

Quarterly GoPhish campaigns against all staff with mailbox access, with
insurer-specific lures: fake NAICOM circulars, fake reinsurer bordereaux
requests, fake "partner settlement mismatch" notices (our real ops traffic).

- Targets: 100% of staff annually; new joiners within 30 days.
- Metric: click rate < 5%, credential-submission rate < 1%, report rate > 60%
  (one-click report button). Failures route to 15-min micro-training, not blame.
- Infrastructure: GoPhish on an isolated VPS, sending domain on a lookalike
  we own, SPF/DKIM aligned so results reflect real deliverability.
- Results feed the threat model (docs/security/threat-model.md) when a lure
  class succeeds — that class becomes a control gap.
