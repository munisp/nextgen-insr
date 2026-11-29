"""
Synthetic data generation for Nigerian insurance platform ML models.

Generates realistic data across all domains:
- Fraud detection (claims with fraud signals)
- Churn prediction (policy/payment/interaction history)
- Claims adjudication (claims with outcomes)
- Credit scoring (telco + financial data)
- Anomaly detection (transaction sequences)
- Graph data (entity relationships for GNN)
- Risk modeling (actuarial data for MCMC)

All data uses Nigerian demographics, currency (NGN), and insurance patterns.

GENERATIVE ASSUMPTIONS (W2-B rewrite, 2026-11-30 — ml-audit gap items 3 & 12)
============================================================================
The previous version sampled the label FIRST and then drew features from
class-conditional distributions with almost disjoint supports, which made
fraud/churn trivially separable (measured AUC 1.0) while the credit label
was effectively independent of the features (measured AUC 0.556).

This rewrite uses a *latent-propensity* generative model instead:

1. Draw a latent, unobserved trait per entity (customer honesty for fraud,
   engagement/loyalty for churn, creditworthiness for credit).
2. Draw observed features from distributions that depend NOISILY on the
   latent trait (each feature is an imperfect proxy; some legit customers
   look suspicious and many fraudsters/defaulters look clean).
3. Draw the label from Bernoulli(sigmoid(latent_score + independent noise)),
   calibrated to a realistic base rate. The independent label noise means
   the classes overlap: the Bayes-optimal AUC is strictly below 1.0 and a
   purely linear model cannot separate the classes.

Nigerian-market realism baked in:
- State distribution weighted toward Lagos / FCT Abuja / Kano / Rivers (PH),
  loosely following population + insurance-penetration patterns.
- Product-specific annual premium bands in NGN (motor third-party at the
  regulated ~N15k-30k band, comprehensive 2.5-5% of vehicle value, HMO
  individual/family, microinsurance N1k-15k, etc.).
- Distribution-channel mix dominated by agents (agent-led distribution is
  still the majority channel in Nigerian retail insurance), with
  direct/online, broker and bancassurance shares.
- Claim seasonality: motor peaks in the festive (Dec-Jan) and rainy
  (Apr-Jul) periods; health peaks in the rainy season (malaria); agric
  around harvest; reflected in `claim_month`.
- Fraud rings: groups of 3-9 synthetic customers that share a phone number,
  address and/or payout bank account and route claims through one
  complicit agent — the dominant organised-fraud pattern reported by
  Nigerian insurers. Ring membership raises latent risk but does NOT
  determine the label.

The fraud/churn/credit generators are fully seed-reproducible (no global
RNG state): pass the same `seed` and you get byte-identical rows.
"""

from __future__ import annotations

import datetime
import json
import math
import random
import uuid
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd


# ── Nigerian Context Constants ────────────────────────────────────────────────

NIGERIAN_FIRST_NAMES_M = [
    "Adebayo", "Chinedu", "Emeka", "Femi", "Ibrahim", "Kunle", "Musa",
    "Obinna", "Segun", "Tunde", "Uche", "Yusuf", "Aliyu", "Dayo",
    "Hassan", "Jide", "Kola", "Nnamdi", "Olu", "Sani",
]
NIGERIAN_FIRST_NAMES_F = [
    "Aisha", "Blessing", "Chioma", "Fatima", "Grace", "Halima", "Ifeoma",
    "Joy", "Kemi", "Lola", "Mercy", "Ngozi", "Oluchi", "Patience",
    "Rita", "Shade", "Titilayo", "Uju", "Wura", "Yemi",
]
NIGERIAN_LAST_NAMES = [
    "Adeyemi", "Bello", "Chukwu", "Danladi", "Eze", "Fagbemi", "Garba",
    "Ibrahim", "Johnson", "Kehinde", "Lawal", "Mohammed", "Nwosu",
    "Okafor", "Peters", "Quadri", "Rabiu", "Suleiman", "Thomas", "Usman",
    "Williams", "Yakubu", "Zubairu", "Abubakar", "Ogundimu", "Olawale",
    "Okeke", "Abdullahi", "Bakare", "Obi",
]
NIGERIAN_STATES = [
    "Lagos", "Abuja", "Kano", "Rivers", "Oyo", "Kaduna", "Enugu",
    "Ogun", "Delta", "Edo", "Anambra", "Imo", "Abia", "Borno",
    "Bauchi", "Plateau", "Kwara", "Osun", "Ondo", "Cross River",
]
# Sampling weights roughly proportional to population x insurance penetration
# (Lagos/FCT/Kano/Rivers dominate the Nigerian commercial insurance market).
STATE_WEIGHTS = [
    0.22, 0.09, 0.09, 0.08, 0.07, 0.06, 0.05,
    0.05, 0.04, 0.04, 0.04, 0.03, 0.03, 0.03,
    0.02, 0.02, 0.02, 0.01, 0.01, 0.01,
]
INSURANCE_PRODUCTS = [
    "motor_comprehensive", "motor_third_party", "health_individual",
    "health_family", "life_term", "life_whole", "travel_domestic",
    "travel_international", "property_home", "property_commercial",
    "marine_cargo", "marine_hull", "agriculture_crop",
    "agriculture_livestock", "professional_indemnity", "microinsurance",
]
# How often each line of business shows up in a claims portfolio
# (motor dominates Nigerian non-life claims counts; agric/marine are rare).
PRODUCT_CLAIM_WEIGHTS = [
    0.24, 0.14, 0.14, 0.10, 0.05, 0.03, 0.03,
    0.02, 0.06, 0.04, 0.02, 0.01, 0.04,
    0.02, 0.02, 0.04,
]
# Annual premium bands in NGN per line of business (low, high) with the
# log-normal sigma used inside the band. Sources: NAICOM regulated motor
# third-party tariffs, typical HMO price lists, microinsurance windows.
PREMIUM_BANDS_NGN: dict[str, tuple[float, float, float]] = {
    "motor_comprehensive":     (150_000, 1_500_000, 0.55),
    "motor_third_party":       (15_000, 30_000, 0.20),
    "health_individual":       (40_000, 180_000, 0.45),
    "health_family":           (120_000, 480_000, 0.40),
    "life_term":               (30_000, 300_000, 0.60),
    "life_whole":              (100_000, 1_000_000, 0.60),
    "travel_domestic":         (5_000, 30_000, 0.50),
    "travel_international":    (15_000, 120_000, 0.50),
    "property_home":           (50_000, 500_000, 0.60),
    "property_commercial":     (250_000, 5_000_000, 0.65),
    "marine_cargo":            (100_000, 2_000_000, 0.60),
    "marine_hull":             (500_000, 10_000_000, 0.60),
    "agriculture_crop":        (10_000, 150_000, 0.55),
    "agriculture_livestock":   (20_000, 250_000, 0.55),
    "professional_indemnity":  (100_000, 2_000_000, 0.60),
    "microinsurance":          (1_000, 15_000, 0.50),
}
# Distribution-channel mix for Nigerian retail insurance
# (agent-led distribution still carries the majority of retail premium).
CHANNELS = ["agent", "direct_online", "broker", "bancassurance"]
CHANNEL_WEIGHTS = [0.52, 0.26, 0.12, 0.10]

DOCUMENT_TYPES = ["national_id", "drivers_license", "passport", "voters_card", "bvn_slip"]
CLAIM_TYPES = [
    "auto_accident", "health_treatment", "property_damage", "theft",
    "fire_damage", "natural_disaster", "death_benefit", "travel_delay",
    "crop_failure", "livestock_loss", "liability", "marine_loss",
]
PAYMENT_METHODS = ["bank_transfer", "ussd", "mobile_money", "card", "cash"]
DEVICE_TYPES = ["android", "ios", "web_chrome", "web_firefox", "web_safari", "ussd_device"]
DEVICE_WEIGHTS = [0.55, 0.12, 0.14, 0.04, 0.03, 0.12]  # Android-dominated market
BANKS = [
    "First Bank", "GTBank", "Access Bank", "Zenith Bank", "UBA",
    "Stanbic IBTC", "Fidelity Bank", "Sterling Bank", "Polaris Bank",
    "Wema Bank", "Ecobank", "Union Bank",
]
OCCUPATIONS = [
    "trader", "civil_servant", "farmer", "teacher", "engineer",
    "doctor", "driver", "artisan", "student", "business_owner",
    "banker", "lawyer", "nurse", "mechanic", "tailor",
]

# Claim seasonality: month-of-year weights per LoB group.
# Motor: festive-season (Dec/Jan) + rainy-season (Apr-Jul) accident peaks.
# Health: rainy-season malaria peaks (Jun-Sep).
# Agric: harvest-window (Oct-Jan) loss assessment.
# Other: roughly flat.
_MONTH_FLAT = [1.0] * 12
MONTH_WEIGHTS_BY_LOB: dict[str, list[float]] = {
    "motor":   [1.35, 1.15, 1.00, 1.20, 1.25, 1.25, 1.20, 1.05, 0.95, 0.95, 1.05, 1.60],
    "health":  [0.90, 0.85, 0.95, 1.05, 1.15, 1.30, 1.35, 1.30, 1.20, 1.00, 0.90, 0.85],
    "agric":   [1.30, 1.20, 0.90, 0.80, 0.80, 0.85, 0.90, 0.95, 1.00, 1.15, 1.35, 1.40],
    "other":   _MONTH_FLAT,
}

_LAGOS_AREAS = ["Ikeja", "Lekki", "Surulere", "Yaba", "Ajah", "Ikorodu", "Victoria Island"]
_STREET_NAMES = [
    "Broad St", "Awolowo Rd", "Adeola Odeku St", "Bode Thomas St", "Allen Avenue",
    "Herbert Macaulay Way", "Nnamdi Azikiwe Rd", "Okpara Avenue", "Aminu Kano Cres",
    "Trans Amadi Rd", "Ring Rd", "Bauchi Rd", "Ogui Rd", "Iwo Rd", "Airport Rd",
]


def _month_group(product: str) -> str:
    if product.startswith("motor"):
        return "motor"
    if product.startswith("health"):
        return "health"
    if product.startswith("agriculture"):
        return "agric"
    return "other"


def _sample_premium_ngn(rng: np.random.Generator, product: str) -> float:
    """Sample an annual premium inside the product's realistic NGN band."""
    lo, hi, sigma = PREMIUM_BANDS_NGN[product]
    log_lo, log_hi = math.log(lo), math.log(hi)
    centre = 0.5 * (log_lo + log_hi)
    spread = 0.5 * (log_hi - log_lo)
    val = centre + spread * 0.9 * float(np.clip(rng.normal(0.0, sigma), -1.6, 1.6))
    return float(min(max(math.exp(val), lo), hi))


def _rand_nin(rnd: random.Random | None = None) -> str:
    r = rnd or random
    return "".join([str(r.randint(0, 9)) for _ in range(11)])


def _rand_bvn(rnd: random.Random | None = None) -> str:
    r = rnd or random
    return "".join([str(r.randint(0, 9)) for _ in range(11)])


def _rand_phone(rnd: random.Random | None = None) -> str:
    r = rnd or random
    prefixes = ["0803", "0805", "0807", "0809", "0810", "0813", "0814",
                "0816", "0703", "0706", "0708", "0802", "0812", "0815"]
    return r.choice(prefixes) + "".join([str(r.randint(0, 9)) for _ in range(7)])


def _rand_ip(rnd: random.Random | None = None) -> str:
    r = rnd or random
    return f"{r.randint(1, 223)}.{r.randint(0, 255)}.{r.randint(0, 255)}.{r.randint(1, 254)}"


def _rand_date(start_year: int = 2020, end_year: int = 2024, rnd: random.Random | None = None) -> str:
    r = rnd or random
    start = datetime.date(start_year, 1, 1)
    end = datetime.date(end_year, 12, 31)
    delta = (end - start).days
    d = start + datetime.timedelta(days=r.randint(0, delta))
    return d.isoformat()


def _rand_name(rnd: random.Random | None = None) -> tuple[str, str, str]:
    r = rnd or random
    gender = r.choice(["M", "F"])
    first = r.choice(NIGERIAN_FIRST_NAMES_M if gender == "M" else NIGERIAN_FIRST_NAMES_F)
    last = r.choice(NIGERIAN_LAST_NAMES)
    return first, last, gender


def _rand_address(rnd: random.Random, state: str) -> str:
    street = rnd.choice(_STREET_NAMES)
    number = rnd.randint(1, 180)
    if state == "Lagos" and rnd.random() < 0.7:
        return f"{number} {street}, {rnd.choice(_LAGOS_AREAS)}, Lagos"
    return f"{number} {street}, {state}"


def _calibrate_threshold(scores: np.ndarray, target_rate: float) -> float:
    """Bisection for the sigmoid offset hitting the requested base rate."""
    lo, hi = -10.0, 10.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if float(np.mean(1.0 / (1.0 + np.exp(-(scores + mid))))) > target_rate:
            hi = mid
        else:
            lo = mid
    return 0.5 * (lo + hi)


# ── Fraud Detection Data ──────────────────────────────────────────────────────

def generate_fraud_dataset(
    n_samples: int = 50_000,
    fraud_rate: float = 0.08,
    seed: int = 42,
) -> pd.DataFrame:
    """Generate realistic fraud detection training data.

    Latent-propensity generative model (see module docstring):
      * each customer has an unobserved honesty trait ``h ~ N(0, 1)``;
      * ~1 in 800 customers belongs to a fraud ring (3-9 members sharing a
        phone / address / payout account and one complicit agent) which
        shifts ``h`` up but does NOT determine the label;
      * every observed feature is a NOISY proxy of ``h`` (heavy-tailed
        measurement noise, so some honest claims look suspicious and many
        fraudulent claims look clean);
      * the label is Bernoulli(sigmoid(beta0 + 1.6*h + 0.9*ring + eps)) with
        eps ~ N(0, 1.1) independent of everything observed, and beta0
        calibrated to the requested base rate.

    Consequence: classes overlap substantially — the Bayes-optimal AUC is
    well below 1.0 and a linear model cannot reach AUC >= 0.98 (this is
    enforced by ai-ml-platform/tests/test_synthetic_generators.py).

    The 22 model-facing columns (15 numeric + 3 binary + 4 categoricals
    encoded at training time) are unchanged from the previous schema so the
    training/serving interface is preserved. Extra realism columns
    (state, channel, claim_month, phone/address/account, fraud_ring_member)
    are present for analysis but are NOT model features.
    """
    rng = np.random.default_rng(seed)
    rnd = random.Random(seed)

    # ── Customer pool (repeat claimants are realistic) ──────────────────────
    n_customers = max(1_000, int(n_samples * 0.55))
    n_agents = max(50, n_customers // 60)

    cust_state = rnd.choices(NIGERIAN_STATES, weights=STATE_WEIGHTS, k=n_customers)
    cust_phone = [_rand_phone(rnd) for _ in range(n_customers)]
    cust_address = [_rand_address(rnd, cust_state[i]) for i in range(n_customers)]
    cust_bank = [rnd.choice(BANKS) for _ in range(n_customers)]
    cust_account = ["".join([str(rnd.randint(0, 9)) for _ in range(10)]) for _ in range(n_customers)]
    cust_agent = [int(rng.integers(0, n_agents)) for _ in range(n_customers)]
    cust_channel = rnd.choices(CHANNELS, weights=CHANNEL_WEIGHTS, k=n_customers)
    cust_doc = [rnd.choice(DOCUMENT_TYPES) for _ in range(n_customers)]
    cust_occupation = [rnd.choice(OCCUPATIONS) for _ in range(n_customers)]

    # Latent honesty trait (higher = riskier). Standard normal.
    cust_h = rng.normal(0.0, 1.0, n_customers)

    # Agent latent corruption -> a realistic long-tailed agent fraud-rate
    # attribute (most agents ~2-5%, a corrupt tail up to ~25%).
    agent_integrity = rng.normal(0.0, 1.0, n_agents)
    agent_fraud_rates = np.clip(0.035 + 0.028 * agent_integrity, 0.005, 0.30)

    # ── Fraud rings: shared phone/address/bank account + complicit agent ────
    n_rings = max(2, n_customers // 800)
    ring_member = np.zeros(n_customers, dtype=bool)
    for _ in range(n_rings):
        ring_size = int(rng.integers(3, 10))
        members = rng.choice(n_customers, size=ring_size, replace=False)
        ring_agent = int(rng.integers(0, n_agents))
        shared_phone = _rand_phone(rnd)
        shared_addr = _rand_address(rnd, rnd.choice(NIGERIAN_STATES))
        shared_acct = "".join([str(rnd.randint(0, 9)) for _ in range(10)])
        shared_bank = rnd.choice(BANKS)
        for m in members:
            ring_member[m] = True
            cust_h[m] += float(rng.normal(1.5, 0.45))     # riskier, but noisy
            agent_fraud_rates[ring_agent] = min(0.30, agent_fraud_rates[ring_agent] + 0.05)
            cust_agent[m] = ring_agent
            if rng.random() < 0.75:
                cust_phone[m] = shared_phone
            if rng.random() < 0.80:
                cust_address[m] = shared_addr
            if rng.random() < 0.65:
                cust_account[m] = shared_acct
                cust_bank[m] = shared_bank

    # How many distinct customers pay out to each account (ring signal).
    from collections import Counter
    account_popularity = Counter(cust_account)
    phone_popularity = Counter(cust_phone)

    records: list[dict[str, Any]] = []
    # Claims are more frequent for higher-h customers (velocity signal).
    claim_weights = 1.0 + np.clip(cust_h, 0, None) * 0.9
    claim_weights = claim_weights / claim_weights.sum()
    # Vectorised draw (one multinomial pass — per-row rng.choice(p=...) is O(n^2)).
    claim_customer_idx = rng.choice(n_customers, size=n_samples, p=claim_weights)

    for i in range(n_samples):
        cid = int(claim_customer_idx[i])
        h = float(cust_h[cid])
        in_ring = bool(ring_member[cid])
        first, last, gender = _rand_name(rnd)

        product = rnd.choices(INSURANCE_PRODUCTS, weights=PRODUCT_CLAIM_WEIGHTS, k=1)[0]
        premium_ngn = _sample_premium_ngn(rng, product)

        # Claim-level risk: noisy view of customer honesty.
        g = 0.95 * h + float(rng.normal(0.0, 0.70))
        sig = 1.0 / (1.0 + math.exp(-g))

        # Severity: LoB-scaled lognormal; riskier claims skew larger relative
        # to premium, but with a wide overlap vs. genuine large losses.
        severity = float(rng.lognormal(mean=0.0, sigma=0.9)) * (0.8 + 1.1 * sig)
        claim_amount_ngn = premium_ngn * float(np.clip(severity, 0.05, 25.0))
        claim_premium_ratio = claim_amount_ngn / max(premium_ngn, 1.0)

        # Policy age: mostly mature policies; risky claims skew younger but
        # plenty of fraudulent claims come from old policies (overlap).
        policy_age_days = int(np.clip(
            rng.gamma(shape=2.2, scale=260.0) * (1.0 - 0.45 * sig) + 1, 1, 3650,
        ))

        # Claim velocity driven by the latent trait + Poisson noise.
        claims_last_30d = int(rng.poisson(math.exp(-1.15 + 0.75 * g)))
        claims_last_90d = claims_last_30d + int(rng.poisson(math.exp(-0.55 + 0.65 * g)))
        claims_last_365d = claims_last_90d + int(rng.poisson(math.exp(0.30 + 0.55 * g)))

        # Documents / biometrics: honest customers occasionally fail checks
        # (bad camera, OCR glare); fraudsters often pass (good forgeries).
        doc_verified = bool(rng.random() < (1.0 / (1.0 + math.exp(-(2.0 - 1.5 * g)))))
        doc_ocr_confidence = float(np.clip(rng.normal(0.89 - 0.14 * sig, 0.055), 0.30, 0.995))
        face_match_score = float(np.clip(rng.normal(0.90 - 0.16 * sig, 0.065), 0.20, 0.995))
        liveness_score = float(np.clip(rng.normal(0.90 - 0.18 * sig, 0.075), 0.10, 0.995))

        # Device / IP behaviour.
        device_type = rnd.choices(DEVICE_TYPES, weights=DEVICE_WEIGHTS, k=1)[0]
        unique_devices_30d = int(1 + rng.poisson(math.exp(-0.35 + 0.70 * g)))
        unique_ips_30d = int(1 + rng.poisson(math.exp(0.65 + 0.80 * g)))
        ip_country_match = bool(rng.random() < (1.0 / (1.0 + math.exp(-(2.4 - 1.6 * g)))))

        # Seasonality + time of day.
        month_w = MONTH_WEIGHTS_BY_LOB[_month_group(product)]
        claim_month = int(rnd.choices(range(1, 13), weights=month_w, k=1)[0])
        night_prob = 0.06 + 0.30 * sig
        if rng.random() < night_prob:
            hour_of_submission = int(rng.integers(0, 24))
        else:
            hour_of_submission = int(rng.integers(8, 19))
        is_weekend = bool(rng.random() < (0.24 + 0.12 * sig))

        # Ring-driven shared payout account; non-ring claims rarely share.
        same_bank_claims_count = int(
            max(0, account_popularity[cust_account[cid]] - 1) + rng.poisson(0.25)
        )
        shared_phone_count = int(max(0, phone_popularity[cust_phone[cid]] - 1))

        agent_id = f"AGT-{cust_agent[cid]:04d}"
        agent_fraud_rate = float(agent_fraud_rates[cust_agent[cid]])

        # ── Label: latent propensity + INDEPENDENT label noise ─────────────
        # The eps term is unobservable: guarantees class overlap.
        label_noise = float(rng.normal(0.0, 0.85))
        label_score = 2.35 * h + 1.00 * float(in_ring) + label_noise
        records.append({
            "customer_id": f"CUST-{cid:06d}",
            "claim_id": f"CLM-{uuid.UUID(int=rnd.getrandbits(128)).hex[:8].upper()}",
            "first_name": first,
            "last_name": last,
            "gender": gender,
            "state": cust_state[cid],
            "policy_product": product,
            "channel": cust_channel[cid],
            "policy_age_days": policy_age_days,
            "premium_ngn": round(premium_ngn, 2),
            "claim_amount_ngn": round(claim_amount_ngn, 2),
            "claim_premium_ratio": round(claim_premium_ratio, 4),
            "claim_type": rnd.choice(CLAIM_TYPES),
            "claim_month": claim_month,
            "claims_last_30d": claims_last_30d,
            "claims_last_90d": claims_last_90d,
            "claims_last_365d": claims_last_365d,
            "doc_type": cust_doc[cid],
            "doc_verified": int(doc_verified),
            "doc_ocr_confidence": round(doc_ocr_confidence, 4),
            "face_match_score": round(face_match_score, 4),
            "liveness_score": round(liveness_score, 4),
            "device_type": device_type,
            "unique_devices_30d": unique_devices_30d,
            "unique_ips_30d": unique_ips_30d,
            "ip_country_match": int(ip_country_match),
            "hour_of_submission": hour_of_submission,
            "is_weekend": int(is_weekend),
            "bank": cust_bank[cid],
            "same_bank_claims_count": same_bank_claims_count,
            "shared_phone_count": shared_phone_count,
            "agent_id": agent_id,
            "agent_fraud_rate": round(agent_fraud_rate, 4),
            "occupation": cust_occupation[cid],
            # Analysis/audit columns (NOT model features):
            "phone_number": cust_phone[cid],
            "address": cust_address[cid],
            "payout_account": cust_account[cid],
            "fraud_ring_member": int(in_ring),
            "_label_score": label_score,  # consumed below, dropped before return
        })

    df = pd.DataFrame(records)
    # Calibrate the sigmoid offset so E[P(fraud)] ~= requested base rate,
    # then draw labels once from the calibrated propensity.
    offset = _calibrate_threshold(df["_label_score"].to_numpy(), fraud_rate)
    p = 1.0 / (1.0 + np.exp(-(df["_label_score"].to_numpy() + offset)))
    df["is_fraud"] = (rng.random(len(df)) < p).astype(int)
    df = df.drop(columns=["_label_score"])
    return df


# ── Churn Prediction Data ─────────────────────────────────────────────────────

def generate_churn_dataset(
    n_samples: int = 40_000,
    churn_rate: float = 0.15,
    seed: int = 43,
) -> pd.DataFrame:
    """Generate realistic churn prediction training data.

    Latent-propensity generative model:
      * each customer has an unobserved engagement/loyalty trait
        ``e ~ N(0, 1)`` (higher = more loyal);
      * every observed feature (payments, app engagement, complaints, NPS,
        product holdings) is a NOISY proxy of ``e`` — loyal customers miss
        payments too, and disengaged customers sometimes stay for the
        inertia of auto-renewal or employer group schemes;
      * label = Bernoulli(sigmoid(beta0 - 1.5*e + eps)), eps ~ N(0, 1.05)
        independent of observed features, beta0 calibrated to churn_rate.

    Churn in Nigerian retail insurance is dominated by non-renewal at
    anniversary (annual motor policies), price shock at renewal, and
    claims-experience dissatisfaction — hence the strongest loadings are on
    missed/late payments, engagement decay and competitor quotes, with the
    rest deliberately weak so the classes overlap.
    """
    rng = np.random.default_rng(seed)
    rnd = random.Random(seed)
    records: list[dict[str, Any]] = []

    for i in range(n_samples):
        customer_id = f"CUST-{i:06d}"
        first, last, gender = _rand_name(rnd)

        e = float(rng.normal(0.0, 1.0))          # latent engagement
        sig_e = 1.0 / (1.0 + math.exp(-e))

        # Demographics (independent of loyalty — no shortcuts).
        age = int(rng.integers(18, 70))
        state = rnd.choices(NIGERIAN_STATES, weights=STATE_WEIGHTS, k=1)[0]
        income_bracket = rnd.choices(["low", "medium", "high"], weights=[0.45, 0.40, 0.15], k=1)[0]
        channel = rnd.choices(CHANNELS, weights=CHANNEL_WEIGHTS, k=1)[0]

        # Tenure: gamma; loyal customers skew longer but overlap heavily.
        tenure_months = int(np.clip(rng.gamma(2.0, 18.0 + 14.0 * sig_e) + 1, 1, 120))

        # Product holdings: engagement weakly raises cross-sell.
        has_motor = bool(rng.random() < 0.55)
        has_health = bool(rng.random() < 0.30 + 0.15 * sig_e)
        has_life = bool(rng.random() < 0.22 + 0.12 * sig_e)
        has_property = bool(rng.random() < 0.15 + 0.10 * sig_e)
        n_policies = int(1 + has_motor + has_health + has_life + has_property)

        # Premium: sum of LoB premiums drawn inside realistic NGN bands.
        total_premium_ngn = 0.0
        if has_motor:
            total_premium_ngn += _sample_premium_ngn(rng, "motor_comprehensive")
        if has_health:
            total_premium_ngn += _sample_premium_ngn(rng, "health_family")
        if has_life:
            total_premium_ngn += _sample_premium_ngn(rng, "life_term")
        if has_property:
            total_premium_ngn += _sample_premium_ngn(rng, "property_home")
        if total_premium_ngn == 0.0:
            total_premium_ngn = _sample_premium_ngn(rng, "microinsurance")

        # Claims experience.
        n_claims_filed = int(rng.poisson(math.exp(0.10 + 0.15 * e)))
        approval_propensity = 1.0 / (1.0 + math.exp(-(0.9 + 0.5 * e)))
        n_claims_approved = int(rng.binomial(n_claims_filed, approval_propensity)) if n_claims_filed else 0
        claim_approval_rate = n_claims_approved / max(n_claims_filed, 1)

        # Payment behaviour: strong but noisy loyalty signal.
        late_payments_12m = int(rng.poisson(math.exp(0.30 - 0.75 * e)))
        missed_payments_12m = int(rng.poisson(math.exp(-1.00 - 0.95 * e)))
        payment_method = rnd.choices(
            PAYMENT_METHODS, weights=[0.30, 0.28, 0.18, 0.16, 0.08], k=1,
        )[0]
        auto_renewal = bool(rng.random() < (1.0 / (1.0 + math.exp(-(-0.35 + 1.25 * e)))))

        # Engagement.
        app_logins_30d = int(rng.poisson(math.exp(1.15 + 0.80 * e)))
        support_calls_90d = int(rng.poisson(math.exp(-0.45 - 0.55 * e)))
        complaints_12m = int(rng.poisson(math.exp(-1.30 - 0.90 * e)))
        nps_score = int(np.clip(round(rng.normal(6.3 + 2.3 * e, 1.9)), 0, 10))
        last_interaction_days = int(np.clip(rng.gamma(2.0, 14.0 - 6.0 * sig_e), 0, 365))

        # Competitor / price-shock signals.
        competitor_quote_requested = bool(rng.random() < (1.0 / (1.0 + math.exp(-(-1.7 - 1.25 * e)))))
        premium_increase_pct = float(np.clip(rng.normal(9.0, 5.5), 0.0, 35.0))

        # Label with independent noise (class overlap by construction).
        label_score = -2.00 * e + float(rng.normal(0.0, 0.90))

        records.append({
            "customer_id": customer_id,
            "first_name": first,
            "last_name": last,
            "gender": gender,
            "age": age,
            "state": state,
            "occupation": rnd.choice(OCCUPATIONS),
            "income_bracket": income_bracket,
            "channel": channel,
            "tenure_months": tenure_months,
            "n_policies": n_policies,
            "total_premium_ngn": round(total_premium_ngn, 2),
            "n_claims_filed": n_claims_filed,
            "n_claims_approved": n_claims_approved,
            "claim_approval_rate": round(claim_approval_rate, 4),
            "late_payments_12m": late_payments_12m,
            "missed_payments_12m": missed_payments_12m,
            "payment_method": payment_method,
            "auto_renewal": int(auto_renewal),
            "app_logins_30d": app_logins_30d,
            "support_calls_90d": support_calls_90d,
            "complaints_12m": complaints_12m,
            "nps_score": nps_score,
            "last_interaction_days": last_interaction_days,
            "has_motor": int(has_motor),
            "has_health": int(has_health),
            "has_life": int(has_life),
            "has_property": int(has_property),
            "competitor_quote_requested": int(competitor_quote_requested),
            "premium_increase_pct": round(premium_increase_pct, 2),
            "_label_score": label_score,
        })

    df = pd.DataFrame(records)
    offset = _calibrate_threshold(df["_label_score"].to_numpy(), churn_rate)
    p = 1.0 / (1.0 + np.exp(-(df["_label_score"].to_numpy() + offset)))
    df["churned"] = (rng.random(len(df)) < p).astype(int)
    df = df.drop(columns=["_label_score"])
    return df


# ── Credit Scoring Data ───────────────────────────────────────────────────────
#
# FEATURE/LABEL DESIGN RATIONALE (W2-B, 2026-11-30; see also
# data_generation/CREDIT_MODEL_DESIGN.md)
#
# Label: 12-month default on a retail (nano/micro/consumer) credit product.
# Base rate target 8-15% — consistent with a *performing-book* Nigerian
# retail/digital-lending portfolio after underwriting screens (raw
# digital-lender charge-off rates run higher; this portfolio is insured).
#
# Feature groups (the deployed CreditScoringNet consumes exactly the 21
# FEATURE_NAMES — unchanged here to preserve the inference contract in
# inference/api_server.py):
#   1. Bureau-style repayment behaviour: existing_loans,
#      loan_repayment_history (share of past instalments paid on time),
#      debt_to_income. Driven by latent creditworthiness w.
#   2. History length / stability: active_sim_months,
#      bank_account_age_months (age of the salary/primary account is the
#      classic bureau "age of oldest account" proxy in a thin-file market).
#   3. Cash-flow: monthly_income/expenses (NGN), savings_ratio.
#   4. Identity verification: bvn/nin/address_verified.
#   5. Telco alternative data: airtime/data spend, recharge regularity,
#      data_consistency_score, contact breadth.
#   6. Mobile-money activity.
# Extra analysis columns (NOT model features yet — wiring them into the
# served feature vector requires an inference-contract change and is a
# W2 handoff): oldest_account_age_months, repayment_history_months,
# missed_payments_24m, bureau_score, bureau_band, income_segment.
#
# The previous generator computed the label as a deterministic function of
# a score that was itself a near-collinear combination of the features, but
# with the sign structure washed out (measured model AUC 0.556 — coin
# flip). Here default is drawn from Bernoulli(sigmoid(beta0 - 1.7*w +
# 0.7*dti_shock + eps)) with eps ~ N(0, 1.0) independent of the features —
# real class overlap, target model AUC 0.70-0.85 (real credit models on
# thin-file Nigerian data do not exceed ~0.8).

_INCOME_SEGMENTS = ["informal_low", "informal_mid", "salaried", "high_income"]
_INCOME_SEGMENT_W = [0.45, 0.25, 0.22, 0.08]
_INCOME_MEDIAN_NGN = {"informal_low": 55_000, "informal_mid": 120_000,
                      "salaried": 280_000, "high_income": 750_000}


def generate_credit_dataset(
    n_samples: int = 35_000,
    default_rate: float = 0.10,
    seed: int = 45,
) -> pd.DataFrame:
    """Generate telco + financial credit scoring data for the Nigerian market.

    Latent creditworthiness ``w ~ N(0, 1)`` drives repayment behaviour,
    debt burden and verification completeness; income is segmented
    (informal low/mid, salaried, high) with realistic NGN levels. The
    12-month default label is Bernoulli with calibrated base rate
    (~8-15%) and independent label noise, so the classes overlap and a
    coin-flip AUC is no longer achievable — but neither is AUC 1.0.
    """
    rng = np.random.default_rng(seed)
    rnd = random.Random(seed)
    records: list[dict[str, Any]] = []

    for i in range(n_samples):
        customer_id = f"CUST-{i:06d}"
        first, last, gender = _rand_name(rnd)
        age = int(rng.integers(18, 65))

        segment = rnd.choices(_INCOME_SEGMENTS, weights=_INCOME_SEGMENT_W, k=1)[0]
        salaried = 1.0 if segment in ("salaried", "high_income") else 0.0
        w = float(rng.normal(0.0, 1.0))           # latent creditworthiness

        # Income (NGN/month) and cash-flow.
        monthly_income_ngn = float(rng.lognormal(
            math.log(_INCOME_MEDIAN_NGN[segment]), 0.45,
        ))
        savings_ratio = float(np.clip(
            rng.normal(0.10 + 0.10 * w + 0.06 * salaried, 0.07), 0.0, 0.55,
        ))
        monthly_expenses_ngn = monthly_income_ngn * (1.0 - savings_ratio)

        # History length / stability (capped by what's possible at this age).
        max_history = max(6.0, (age - 17) * 12.0)
        active_sim_months = int(np.clip(
            rng.normal(30 + 0.30 * max_history + 7.0 * w, 16.0), 1, max_history,
        ))
        bank_account_age_months = int(np.clip(
            rng.normal(0.65 * active_sim_months + 6.0 * salaried, 12.0), 0, max_history,
        ))
        oldest_account_age_months = int(np.clip(
            max(bank_account_age_months, rng.normal(bank_account_age_months + 10.0, 12.0)),
            0, max_history,
        ))

        # Bureau-style repayment behaviour.
        existing_loans = int(rng.poisson(math.exp(-0.75 - 0.30 * w + 0.35 * salaried)))
        if existing_loans > 0:
            repayment_history_months = int(np.clip(
                rng.normal(min(bank_account_age_months, 18 + 6 * w), 6.0), 1, 240,
            ))
            loan_repayment_history = float(np.clip(rng.normal(0.74 + 0.16 * w, 0.11), 0.0, 1.0))
            missed_payments_24m = int(rng.poisson(math.exp(0.55 - 1.05 * w)))
        else:
            repayment_history_months = 0
            loan_repayment_history = 0.0
            missed_payments_24m = 0

        # Debt burden; adverse borrowers carry more DTI. Occasional income
        # shocks (job loss, business failure) hit even good borrowers.
        debt_to_income = float(np.clip(
            rng.normal(0.26 - 0.16 * w + 0.08 * min(existing_loans, 3), 0.11), 0.0, 1.2,
        ))
        dti_shock = float(max(0.0, debt_to_income - 0.55) * 2.0)

        # Identity verification (BVN/NIN penetration is high but not total).
        bvn_verified = bool(rng.random() < float(np.clip(0.74 + 0.14 * salaried + 0.04 * w, 0, 0.98)))
        nin_verified = bool(rng.random() < float(np.clip(0.66 + 0.14 * salaried + 0.04 * w, 0, 0.98)))
        address_verified = bool(rng.random() < float(np.clip(0.55 + 0.12 * salaried + 0.05 * w, 0, 0.97)))

        # Telco alternative data: spend scales weakly with income; regularity
        # with creditworthiness. Deliberately weak signals (realistic).
        income_ratio = monthly_income_ngn / 120_000.0
        monthly_airtime_ngn = float(rng.lognormal(
            math.log(900.0 * income_ratio ** 0.35), 0.55,
        ))
        monthly_data_gb = float(rng.lognormal(
            math.log(2.2 * income_ratio ** 0.30), 0.65,
        ))
        calls_per_day = float(rng.poisson(4.0 + 1.5 * salaried))
        sms_per_day = float(rng.poisson(2.0))
        unique_contacts_30d = int(np.clip(rng.normal(45 + 25 * salaried + 8 * w, 22), 3, 300))
        network_operator = rnd.choices(
            ["MTN", "Glo", "Airtel", "9mobile"], weights=[0.42, 0.28, 0.22, 0.08], k=1,
        )[0]
        recharge_frequency_30d = int(1 + rng.poisson(math.exp(1.05 + 0.30 * w)))
        data_consistency_score = float(np.clip(rng.normal(0.62 + 0.14 * w, 0.16), 0.05, 1.0))

        # Mobile money.
        mobile_money_active = bool(rng.random() < (0.40 + 0.16 * salaried))
        mobile_money_txn_30d = int(rng.poisson(max(0.1, 7.0 + 3.0 * w))) if mobile_money_active else 0
        mobile_money_volume_30d = (
            float(rng.lognormal(math.log(15_000 * income_ratio ** 0.5), 0.8))
            if mobile_money_active else 0.0
        )

        # Bureau-style composite score (analysis column; CRC/CreditRegistry
        # analogue) and the legacy telco+bureau composite kept for schema
        # compatibility.
        bureau_score = int(np.clip(round(575 + 85 * w + 20 * bvn_verified + rng.normal(0, 35)), 300, 850))
        bureau_band = (
            "A" if bureau_score >= 750 else "B" if bureau_score >= 700 else
            "C" if bureau_score >= 650 else "D" if bureau_score >= 600 else
            "E" if bureau_score >= 550 else "F"
        )
        credit_score = bureau_score
        credit_grade = bureau_band

        # ── Label: 12-month default ────────────────────────────────────────
        label_score = (
            -1.70 * w
            + 0.70 * dti_shock
            - 0.35 * salaried
            + float(rng.normal(0.0, 1.00))   # independent shock (income loss, health)
        )

        records.append({
            "customer_id": customer_id,
            "first_name": first,
            "last_name": last,
            "gender": gender,
            "age": age,
            "state": rnd.choices(NIGERIAN_STATES, weights=STATE_WEIGHTS, k=1)[0],
            "occupation": rnd.choice(OCCUPATIONS),
            # ── 21 model features (deployed contract, order preserved) ──
            "monthly_airtime_ngn": round(monthly_airtime_ngn, 2),
            "monthly_data_gb": round(monthly_data_gb, 2),
            "active_sim_months": active_sim_months,
            "calls_per_day": round(calls_per_day, 1),
            "sms_per_day": round(sms_per_day, 1),
            "unique_contacts_30d": unique_contacts_30d,
            "network_operator": network_operator,
            "recharge_frequency_30d": recharge_frequency_30d,
            "data_consistency_score": round(data_consistency_score, 4),
            "bank_account_age_months": bank_account_age_months,
            "monthly_income_ngn": round(monthly_income_ngn, 2),
            "monthly_expenses_ngn": round(monthly_expenses_ngn, 2),
            "savings_ratio": round(savings_ratio, 4),
            "existing_loans": existing_loans,
            "loan_repayment_history": round(loan_repayment_history, 4),
            "debt_to_income": round(debt_to_income, 4),
            "bvn_verified": int(bvn_verified),
            "nin_verified": int(nin_verified),
            "address_verified": int(address_verified),
            "mobile_money_active": int(mobile_money_active),
            "mobile_money_txn_30d": mobile_money_txn_30d,
            "mobile_money_volume_30d": round(mobile_money_volume_30d, 2),
            # ── legacy + analysis columns (not model features) ──
            "credit_score": credit_score,
            "credit_grade": credit_grade,
            "oldest_account_age_months": oldest_account_age_months,
            "repayment_history_months": repayment_history_months,
            "missed_payments_24m": missed_payments_24m,
            "bureau_score": bureau_score,
            "bureau_band": bureau_band,
            "income_segment": segment,
            "_label_score": label_score,
        })

    df = pd.DataFrame(records)
    offset = _calibrate_threshold(df["_label_score"].to_numpy(), default_rate)
    p = 1.0 / (1.0 + np.exp(-(df["_label_score"].to_numpy() + offset)))
    df["defaulted"] = (rng.random(len(df)) < p).astype(int)
    df = df.drop(columns=["_label_score"])
    return df


# ── Claims Adjudication Data ──────────────────────────────────────────────────

def generate_claims_dataset(n_samples: int = 30_000) -> pd.DataFrame:
    """Generate claims adjudication training data with outcome labels."""
    rng = np.random.default_rng(44)
    records: list[dict[str, Any]] = []

    for i in range(n_samples):
        claim_id = f"CLM-{i:06d}"
        first, last, gender = _rand_name()

        claim_type = random.choice(CLAIM_TYPES)
        product = random.choice(INSURANCE_PRODUCTS)
        claim_amount = float(rng.integers(5_000, 5_000_000))
        policy_limit = claim_amount * float(rng.uniform(1.0, 5.0))
        claim_to_limit_ratio = claim_amount / max(policy_limit, 1)

        # Document completeness
        n_docs_required = int(rng.integers(2, 6))
        n_docs_submitted = int(rng.integers(max(1, n_docs_required - 2), n_docs_required + 1))
        doc_completeness = min(1.0, n_docs_submitted / max(n_docs_required, 1))

        # Timing features
        days_since_incident = int(rng.integers(0, 365))
        days_since_policy_start = int(rng.integers(30, 3650))
        is_within_waiting_period = days_since_policy_start < 90

        # History
        prior_claims_count = int(rng.poisson(1.5))
        prior_claims_approved_pct = float(rng.uniform(0.5, 1.0))
        prior_fraud_flags = int(rng.poisson(0.1))

        # Verification scores
        doc_authenticity_score = float(rng.uniform(0.7, 1.0))
        witness_available = bool(rng.random() < 0.6)
        police_report_filed = bool(rng.random() < 0.4) if claim_type in ["theft", "auto_accident"] else False
        hospital_report = bool(rng.random() < 0.8) if claim_type == "health_treatment" else False

        # Fraud risk score from fraud model
        fraud_risk_score = float(rng.uniform(0.0, 0.3))
        if rng.random() < 0.1:
            fraud_risk_score = float(rng.uniform(0.3, 0.9))

        # Determine outcome based on features
        approve_prob = 0.7
        if doc_completeness < 0.8:
            approve_prob -= 0.2
        if is_within_waiting_period:
            approve_prob -= 0.3
        if fraud_risk_score > 0.5:
            approve_prob -= 0.3
        if claim_to_limit_ratio > 0.9:
            approve_prob -= 0.1
        if prior_fraud_flags > 0:
            approve_prob -= 0.2

        approve_prob = max(0.05, min(0.95, approve_prob))
        r = rng.random()
        if r < approve_prob:
            outcome = "approved"
            payout_ratio = float(rng.uniform(0.6, 1.0))
        elif r < approve_prob + (1 - approve_prob) * 0.4:
            outcome = "partially_approved"
            payout_ratio = float(rng.uniform(0.2, 0.6))
        else:
            outcome = "denied"
            payout_ratio = 0.0

        records.append({
            "claim_id": claim_id,
            "customer_id": f"CUST-{rng.integers(0, 50000):06d}",
            "first_name": first,
            "last_name": last,
            "claim_type": claim_type,
            "product": product,
            "claim_amount_ngn": round(claim_amount, 2),
            "policy_limit_ngn": round(policy_limit, 2),
            "claim_to_limit_ratio": round(claim_to_limit_ratio, 4),
            "n_docs_required": n_docs_required,
            "n_docs_submitted": n_docs_submitted,
            "doc_completeness": round(doc_completeness, 4),
            "days_since_incident": days_since_incident,
            "days_since_policy_start": days_since_policy_start,
            "is_within_waiting_period": int(is_within_waiting_period),
            "prior_claims_count": prior_claims_count,
            "prior_claims_approved_pct": round(prior_claims_approved_pct, 4),
            "prior_fraud_flags": prior_fraud_flags,
            "doc_authenticity_score": round(doc_authenticity_score, 4),
            "witness_available": int(witness_available),
            "police_report_filed": int(police_report_filed),
            "hospital_report": int(hospital_report),
            "fraud_risk_score": round(fraud_risk_score, 4),
            "outcome": outcome,
            "payout_ratio": round(payout_ratio, 4),
        })

    return pd.DataFrame(records)


# ── Anomaly Detection Data ────────────────────────────────────────────────────

def generate_anomaly_dataset(n_samples: int = 100_000, anomaly_rate: float = 0.03) -> pd.DataFrame:
    """Generate transaction data with anomalies for autoencoder training."""
    rng = np.random.default_rng(46)
    records: list[dict[str, Any]] = []

    for i in range(n_samples):
        is_anomaly = rng.random() < anomaly_rate
        txn_id = f"TXN-{i:08d}"
        customer_id = f"CUST-{rng.integers(0, 20000):06d}"

        # Normal transaction patterns
        amount = float(rng.lognormal(9.5, 1.2))
        if is_anomaly:
            anomaly_type = rng.choice(["amount", "velocity", "pattern", "location"])
            if anomaly_type == "amount":
                amount = float(rng.lognormal(13.0, 1.0))  # Much larger
            elif anomaly_type == "velocity":
                amount = float(rng.lognormal(9.5, 1.2))  # Normal amount but high frequency
        else:
            anomaly_type = "none"

        hour = int(rng.integers(0, 24))
        if is_anomaly and anomaly_type == "pattern":
            hour = int(rng.choice([2, 3, 4]))  # Unusual hours

        day_of_week = int(rng.integers(0, 7))
        txn_type = random.choice(["premium_payment", "claim_payout", "refund", "transfer", "fee"])
        channel = random.choice(["mobile_app", "web", "ussd", "bank_transfer", "pos"])

        # Behavioral features
        avg_txn_amount_30d = amount * float(rng.uniform(0.8, 1.2)) if not is_anomaly else amount * float(rng.uniform(0.1, 0.3))
        txn_count_24h = int(rng.poisson(2)) if not is_anomaly else int(rng.poisson(15))
        txn_count_1h = int(rng.poisson(0.3)) if not is_anomaly else int(rng.poisson(5))
        days_since_last_txn = int(rng.integers(0, 30)) if not is_anomaly else int(rng.integers(0, 3))
        amount_deviation = abs(amount - avg_txn_amount_30d) / max(avg_txn_amount_30d, 1)

        records.append({
            "txn_id": txn_id,
            "customer_id": customer_id,
            "amount_ngn": round(amount, 2),
            "hour": hour,
            "day_of_week": day_of_week,
            "txn_type": txn_type,
            "channel": channel,
            "avg_txn_amount_30d": round(avg_txn_amount_30d, 2),
            "txn_count_24h": txn_count_24h,
            "txn_count_1h": txn_count_1h,
            "days_since_last_txn": days_since_last_txn,
            "amount_deviation": round(amount_deviation, 4),
            "is_anomaly": int(is_anomaly),
            "anomaly_type": anomaly_type,
        })

    return pd.DataFrame(records)


# ── Graph Data for GNN ────────────────────────────────────────────────────────

def generate_graph_dataset(
    n_customers: int = 10_000,
    n_agents: int = 500,
    n_claims: int = 15_000,
    n_banks: int = 12,
    fraud_ring_count: int = 30,
) -> dict[str, Any]:
    """Generate entity relationship graph data for GNN fraud detection.

    Creates nodes (customers, agents, claims, banks) and edges (relationships)
    with realistic fraud ring patterns.
    """
    rng = np.random.default_rng(47)

    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    fraud_ring_members: set[str] = set()

    # Generate fraud rings first
    for ring_id in range(fraud_ring_count):
        ring_size = int(rng.integers(3, 12))
        ring_agent = f"AGT-{rng.integers(0, n_agents):04d}"
        ring_bank = random.choice(BANKS)
        ring_address = f"{rng.integers(1, 100)} {random.choice(['Broad St', 'Marina', 'Awolowo Rd', 'Adeola Odeku'])}, {random.choice(NIGERIAN_STATES)}"

        ring_customer_ids = [f"CUST-{rng.integers(0, n_customers):06d}" for _ in range(ring_size)]
        fraud_ring_members.update(ring_customer_ids)

        # Connect ring members to each other
        for j, c1 in enumerate(ring_customer_ids):
            for c2 in ring_customer_ids[j + 1:]:
                edges.append({
                    "source": c1, "target": c2,
                    "edge_type": "shared_address",
                    "weight": float(rng.uniform(0.7, 1.0)),
                    "ring_id": ring_id,
                })
            edges.append({
                "source": c1, "target": ring_agent,
                "edge_type": "agent_customer",
                "weight": float(rng.uniform(0.8, 1.0)),
                "ring_id": ring_id,
            })

    # Customer nodes
    for i in range(n_customers):
        cid = f"CUST-{i:06d}"
        first, last, gender = _rand_name()
        is_in_ring = cid in fraud_ring_members
        nodes.append({
            "node_id": cid,
            "node_type": "customer",
            "name": f"{first} {last}",
            "state": random.choice(NIGERIAN_STATES),
            "n_policies": int(rng.integers(1, 5)),
            "total_premium": float(rng.integers(10_000, 500_000)),
            "n_claims": int(rng.poisson(2.0 if is_in_ring else 1.0)),
            "risk_score": float(rng.uniform(0.5, 0.95)) if is_in_ring else float(rng.uniform(0.0, 0.4)),
            "is_fraudulent": int(is_in_ring),
        })

    # Agent nodes
    for i in range(n_agents):
        aid = f"AGT-{i:04d}"
        first, last, _ = _rand_name()
        nodes.append({
            "node_id": aid,
            "node_type": "agent",
            "name": f"{first} {last}",
            "state": random.choice(NIGERIAN_STATES),
            "n_customers": int(rng.integers(10, 200)),
            "total_premium_sold": float(rng.integers(500_000, 50_000_000)),
            "fraud_flag_count": int(rng.poisson(0.3)),
            "is_fraudulent": 0,
        })

    # Bank nodes
    for i, bank_name in enumerate(BANKS[:n_banks]):
        nodes.append({
            "node_id": f"BANK-{i:03d}",
            "node_type": "bank",
            "name": bank_name,
            "n_accounts": int(rng.integers(1000, 50000)),
            "is_fraudulent": 0,
        })

    # Claim nodes
    for i in range(n_claims):
        clid = f"CLM-{i:06d}"
        customer = f"CUST-{rng.integers(0, n_customers):06d}"
        is_fraud_claim = customer in fraud_ring_members and rng.random() < 0.6
        nodes.append({
            "node_id": clid,
            "node_type": "claim",
            "claim_type": random.choice(CLAIM_TYPES),
            "amount": float(rng.integers(10_000, 3_000_000)),
            "is_fraudulent": int(is_fraud_claim),
        })
        edges.append({
            "source": customer, "target": clid,
            "edge_type": "filed_claim",
            "weight": 1.0,
            "ring_id": -1,
        })

    # Normal edges (non-fraud)
    for i in range(n_customers):
        cid = f"CUST-{i:06d}"
        # Customer-Agent
        agent = f"AGT-{rng.integers(0, n_agents):04d}"
        edges.append({
            "source": cid, "target": agent,
            "edge_type": "agent_customer",
            "weight": float(rng.uniform(0.3, 0.8)),
            "ring_id": -1,
        })
        # Customer-Bank
        bank = f"BANK-{rng.integers(0, n_banks):03d}"
        edges.append({
            "source": cid, "target": bank,
            "edge_type": "has_account",
            "weight": float(rng.uniform(0.3, 0.7)),
            "ring_id": -1,
        })

    return {
        "nodes": pd.DataFrame(nodes),
        "edges": pd.DataFrame(edges),
        "fraud_ring_count": fraud_ring_count,
        "fraud_ring_members": list(fraud_ring_members),
    }


# ── MCMC Risk Data ────────────────────────────────────────────────────────────

def generate_risk_dataset(n_policies: int = 20_000, n_years: int = 5) -> pd.DataFrame:
    """Generate actuarial data for Bayesian/MCMC risk modeling."""
    rng = np.random.default_rng(48)
    records: list[dict[str, Any]] = []

    for i in range(n_policies):
        policy_id = f"POL-{i:06d}"
        product = random.choice(INSURANCE_PRODUCTS)
        state = random.choice(NIGERIAN_STATES)

        # Risk factors
        age = int(rng.integers(18, 70))
        gender = random.choice(["M", "F"])
        occupation_risk = float(rng.uniform(0.1, 0.9))

        # Premium and exposure
        premium = float(rng.lognormal(10.5, 1.0))
        sum_insured = premium * float(rng.uniform(10, 100))
        exposure_years = float(rng.uniform(0.5, float(n_years)))

        # Loss history
        base_loss_rate = 0.15
        if product.startswith("motor"):
            base_loss_rate = 0.25
        elif product.startswith("health"):
            base_loss_rate = 0.35
        elif product.startswith("agriculture"):
            base_loss_rate = 0.20

        # Age adjustment
        if age > 55:
            base_loss_rate *= 1.3
        elif age < 25:
            base_loss_rate *= 1.2

        n_losses = int(rng.poisson(base_loss_rate * exposure_years))
        total_loss = 0.0
        loss_amounts: list[float] = []
        for _ in range(n_losses):
            loss = float(rng.lognormal(math.log(premium * 0.5), 0.8))
            loss = min(loss, sum_insured)
            loss_amounts.append(loss)
            total_loss += loss

        loss_ratio = total_loss / max(premium * exposure_years, 1)

        records.append({
            "policy_id": policy_id,
            "product": product,
            "state": state,
            "age": age,
            "gender": gender,
            "occupation_risk": round(occupation_risk, 4),
            "premium_ngn": round(premium, 2),
            "sum_insured_ngn": round(sum_insured, 2),
            "exposure_years": round(exposure_years, 2),
            "n_losses": n_losses,
            "total_loss_ngn": round(total_loss, 2),
            "loss_ratio": round(loss_ratio, 4),
            "max_single_loss_ngn": round(max(loss_amounts) if loss_amounts else 0, 2),
            "avg_loss_ngn": round(sum(loss_amounts) / len(loss_amounts) if loss_amounts else 0, 2),
        })

    return pd.DataFrame(records)


# ── Master Generator ──────────────────────────────────────────────────────────

def generate_all_datasets(output_dir: str | Path = "data", seed: int = 42) -> dict[str, Path]:
    """Generate all synthetic datasets and save as parquet files.

    `seed` fully determines the fraud/churn/credit datasets (they use only
    local RNGs). The legacy claims/anomaly/graph/risk generators still use
    module-level `random`, so we seed it here for whole-run reproducibility.
    """
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    random.seed(seed)  # legacy generators below use module-level random

    paths: dict[str, Path] = {}

    print("Generating fraud detection dataset (50,000 samples)...")
    fraud_df = generate_fraud_dataset(50_000, seed=seed)
    p = output_dir / "fraud_detection.parquet"
    fraud_df.to_parquet(p, index=False)
    paths["fraud"] = p
    print(f"  -> {p} ({len(fraud_df)} rows, fraud rate: {fraud_df['is_fraud'].mean():.2%})")

    print("Generating churn prediction dataset (40,000 samples)...")
    churn_df = generate_churn_dataset(40_000, seed=seed + 1)
    p = output_dir / "churn_prediction.parquet"
    churn_df.to_parquet(p, index=False)
    paths["churn"] = p
    print(f"  -> {p} ({len(churn_df)} rows, churn rate: {churn_df['churned'].mean():.2%})")

    print("Generating claims adjudication dataset (30,000 samples)...")
    claims_df = generate_claims_dataset(30_000)
    p = output_dir / "claims_adjudication.parquet"
    claims_df.to_parquet(p, index=False)
    paths["claims"] = p
    print(f"  -> {p} ({len(claims_df)} rows)")

    print("Generating credit scoring dataset (35,000 samples)...")
    credit_df = generate_credit_dataset(35_000, seed=seed + 3)
    p = output_dir / "credit_scoring.parquet"
    credit_df.to_parquet(p, index=False)
    paths["credit"] = p
    print(f"  -> {p} ({len(credit_df)} rows, default rate: {credit_df['defaulted'].mean():.2%})")

    print("Generating anomaly detection dataset (100,000 samples)...")
    anomaly_df = generate_anomaly_dataset(100_000)
    p = output_dir / "anomaly_detection.parquet"
    anomaly_df.to_parquet(p, index=False)
    paths["anomaly"] = p
    print(f"  -> {p} ({len(anomaly_df)} rows, anomaly rate: {anomaly_df['is_anomaly'].mean():.2%})")

    print("Generating graph dataset (10,000 customers, 500 agents, 15,000 claims)...")
    graph_data = generate_graph_dataset()
    nodes_p = output_dir / "graph_nodes.parquet"
    edges_p = output_dir / "graph_edges.parquet"
    graph_data["nodes"].to_parquet(nodes_p, index=False)
    graph_data["edges"].to_parquet(edges_p, index=False)
    paths["graph_nodes"] = nodes_p
    paths["graph_edges"] = edges_p
    meta_p = output_dir / "graph_meta.json"
    with open(meta_p, "w") as f:
        json.dump({
            "fraud_ring_count": graph_data["fraud_ring_count"],
            "fraud_ring_member_count": len(graph_data["fraud_ring_members"]),
        }, f, indent=2)
    print(f"  -> {nodes_p} ({len(graph_data['nodes'])} nodes)")
    print(f"  -> {edges_p} ({len(graph_data['edges'])} edges)")

    print("Generating risk/actuarial dataset (20,000 policies)...")
    risk_df = generate_risk_dataset(20_000)
    p = output_dir / "risk_actuarial.parquet"
    risk_df.to_parquet(p, index=False)
    paths["risk"] = p
    print(f"  -> {p} ({len(risk_df)} rows, avg loss ratio: {risk_df['loss_ratio'].mean():.2%})")

    print(f"\nAll datasets generated in {output_dir}/ (seed={seed})")
    return paths


if __name__ == "__main__":
    generate_all_datasets()
