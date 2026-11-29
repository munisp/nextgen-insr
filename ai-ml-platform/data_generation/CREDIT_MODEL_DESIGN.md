# Credit Scoring Model — Feature & Label Design (W2-B, 2026-11-30)

Closes ml-audit gap item 12: the previous generator produced a default label
that was effectively independent of the features (measured deployed AUC
0.556 — a coin flip). This document records the redesign rationale.

## Label

**12-month default** on a retail credit product (nano/micro/consumer loan
book serviced by the insurer's lending partners).

* **Base rate target: 8–15%.** Raw Nigerian digital-lender charge-off rates
  run far higher (20–40%+), but those are pre-underwriting, uninsured
  portfolios. For a *performing, insured retail book* after BVN/NIN-based
  underwriting screens, an 8–15% annual default band is the credible range
  used by Nigerian retail-lending risk teams; we calibrate to 10%.
* The label is drawn as `Bernoulli(sigmoid(beta0 - 1.7*w + 0.7*dti_shock
  - 0.35*salaried + eps))` with `eps ~ N(0, 1.0)` **independent of all
  observed features** and `beta0` calibrated to the base rate. The
  independent shock stands in for job loss, business failure and health
  shocks — the dominant *unpredictable* default drivers in the Nigerian
  informal economy. It guarantees genuine class overlap: no model, however
  flexible, can reach AUC 1.0, and a realistic model lands in the
  0.70–0.85 band (thin-file credit models do not exceed ~0.8 in practice).

## Latent structure

* `w ~ N(0,1)` — unobserved creditworthiness (repayment willingness +
  stability).
* Income **segment** (`informal_low` 45%, `informal_mid` 25%, `salaried`
  22%, `high_income` 8%) with NGN medians 55k / 120k / 280k / 750k per
  month — informal-sector dominance is the defining feature of Nigerian
  retail lending.

## Feature groups (deployed contract: 21 features, order preserved)

The served model (`inference/api_server.py:/predict/credit`) consumes
exactly `CreditScoringNet.FEATURE_NAMES` (21 features) — unchanged here so
the inference contract, ONNX export shape and request schema stay valid.

1. **Repayment behaviour (bureau-style):** `existing_loans`,
   `loan_repayment_history` (share of past instalments paid on time; 0 when
   no loans — thin file), `debt_to_income`.
2. **History length / stability:** `active_sim_months`,
   `bank_account_age_months`. In a thin-file market, account age is the
   standard "age of oldest account" proxy.
3. **Cash-flow:** `monthly_income_ngn`, `monthly_expenses_ngn`,
   `savings_ratio` (NGN; income-segment scaled).
4. **Identity verification:** `bvn_verified`, `nin_verified`,
   `address_verified` — BVN/NIN penetration is high but not universal, and
   verification correlates weakly with creditworthiness.
5. **Telco alternative data:** `monthly_airtime_ngn`, `monthly_data_gb`,
   `calls_per_day`, `sms_per_day`, `unique_contacts_30d`,
   `recharge_frequency_30d`, `data_consistency_score` — deliberately *weak*
   signals (realistic for airtime-based scoring; MTN/Glo/Airtel/9mobile
   mix at 42/28/22/8).
6. **Mobile money:** `mobile_money_active`, `mobile_money_txn_30d`,
   `mobile_money_volume_30d`.

## Analysis columns (NOT model features — future handoff)

The dataset also emits `oldest_account_age_months`,
`repayment_history_months`, `missed_payments_24m`, `bureau_score`,
`bureau_band` (A–F, CRC/CreditRegistry-style), and `income_segment`.
Wiring these into the served feature vector changes the inference contract
(`api_server.py` request schema + ONNX input dim), which is outside the
W2-B partition — recorded as a handoff to the inference owner.

## Why the old model was a coin flip

The previous generator built `credit_score` as a near-collinear weighted
sum of the features and then set `default_prob = 1 - (score-300)/550` —
but the score's *sign structure* was washed out by additive verification
bonuses and noise that were uncorrelated with default, so the learned
mapping had ~no out-of-sample signal (measured AUC 0.5562 in
`results/training_results.json`, old run). The redesign drives both the
features and the label from the shared latent `w` plus independent label
noise, which is the standard latent-variable recipe for realistic credit
data with controllable Bayes AUC.
