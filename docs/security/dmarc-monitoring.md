# DMARC Monitoring (W35-P2 #33)

Claims-settlement and OTP email are prime spoofing targets; the public
claims promise makes lookalike domains high-value.

- Policy target: `p=reject` on aginsuranceplc.com with `rua` aggregate
  reporting to the security mailbox. `scripts/security/dmarc_check.sh`
  asserts the record weekly (CI cron) and fails loud on downgrade.
- Aggregate reports parsed monthly: unknown senders → takedown workflow;
  legitimate-but-unauthenticated senders → SPF/DKIM fix.
- Lookalike domains: certificate-transparency watch (crt.sh) for
  `aginsurance`/`ag-insurance` permutations, weekly, same cron.
