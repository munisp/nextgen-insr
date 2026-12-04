"""marts_d7_d12.py — 2026-12-04 (W35, W31-deferred): D7–D12 public-dashboard
marts. D1–D6 shipped in W14; the spec's remaining six metrics land here as
Gold-layer marts computed from real ledger tables:

  D7  decline mix by declinature family (A/B/C/D/E/F/L coding)
  D8  E-share gaming test (boundary clustering around auto-bind caps)
  D9  partner STP rate by partner (clause-14 consequence ladder input)
  D10 complaint rate per 1,000 claims + uphold rate
  D11 recovery pipeline value + ageing buckets
  D12 lapse / persistency rate by product and vintage

Each builder returns a pandas DataFrame; the runner merges them into the
Gold Delta layer via the same incremental merge as gold_datasets.py. No PII:
all marts are aggregates only.
"""

from __future__ import annotations

import logging
from typing import Any

import pandas as pd

logger = logging.getLogger("lakehouse.marts_d7_d12")


def _pg_conn() -> Any:
    import os

    import psycopg2

    return psycopg2.connect(os.environ["DATABASE_URL"])


def build_d7_decline_mix(conn: Any, week_ending: str) -> pd.DataFrame:
    """D7 — declines by declinature family with denominators (C,D,F,L)."""
    df = pd.read_sql(
        """
        SELECT %s::date AS week_ending,
               COALESCE(metadata->>'declinatureFamily', 'uncoded') AS family,
               count(*)::int AS declines
          FROM underwriting_assessments
         WHERE decision = 'decline'
           AND "createdAt" >= %s::date - interval '7 days'
           AND "createdAt" <  %s::date
         GROUP BY 2
        """,
        conn,
        params=(week_ending, week_ending, week_ending),
    )
    total = int(df["declines"].sum()) if not df.empty else 0
    df["share_pct"] = (df["declines"] / total * 100).round(2) if total else 0.0
    return df


def build_d8_eshare_gaming(conn: Any, week_ending: str) -> pd.DataFrame:
    """D8 — E-share gaming test: quote premium mass within ±2% of each
    auto-bind authority cap vs. the surrounding ±10% band. A spike at the
    boundary is the gaming signal."""
    return pd.read_sql(
        """
        WITH caps AS (
          SELECT 25000000 AS cap_kobo, 'agent' AS tier
          UNION ALL SELECT 200000000, 'senior'
        ),
        q AS (
          SELECT (metadata->'pricing'->>'ratingEnginePremium')::numeric AS premium_kobo
            FROM policy_quotes
           WHERE "createdAt" >= %s::date - interval '7 days'
             AND "createdAt" <  %s::date
             AND metadata->'pricing'->>'ratingEnginePremium' IS NOT NULL
        )
        SELECT %s::date AS week_ending, caps.tier,
               count(*) FILTER (
                 WHERE q.premium_kobo BETWEEN caps.cap_kobo * 0.98 AND caps.cap_kobo * 1.02
               )::int AS near_boundary,
               count(*) FILTER (
                 WHERE q.premium_kobo BETWEEN caps.cap_kobo * 0.90 AND caps.cap_kobo * 1.10
               )::int AS band,
               CASE WHEN count(*) FILTER (
                 WHERE q.premium_kobo BETWEEN caps.cap_kobo * 0.90 AND caps.cap_kobo * 1.10
               ) > 0
               THEN round(
                 count(*) FILTER (WHERE q.premium_kobo BETWEEN caps.cap_kobo * 0.98 AND caps.cap_kobo * 1.02)::numeric
                 / count(*) FILTER (WHERE q.premium_kobo BETWEEN caps.cap_kobo * 0.90 AND caps.cap_kobo * 1.10), 4)
               END AS boundary_share
          FROM q CROSS JOIN caps
         GROUP BY caps.tier
        """,
        conn,
        params=(week_ending, week_ending, week_ending),
    )


def build_d9_partner_stp(conn: Any, week_ending: str) -> pd.DataFrame:
    """D9 — per-partner STP auto rate (clause-14 consequence ladder input)."""
    return pd.read_sql(
        """
        SELECT %s::date AS week_ending,
               p.metadata->>'partnerCode' AS partner_code,
               count(*)::int AS claims,
               count(*) FILTER (WHERE d.decision = 'auto_approve')::int AS stp_auto,
               round(count(*) FILTER (WHERE d.decision = 'auto_approve')::numeric
                     / NULLIF(count(*), 0) * 100, 2) AS stp_rate_pct
          FROM claims c
          JOIN policies p ON p.id = c."policyId"
          JOIN claim_stp_decisions d ON d.claim_id = c.id
         WHERE p.metadata->>'channel' = 'embedded'
           AND c."reportedDate" >= %s::date - interval '7 days'
           AND c."reportedDate" <  %s::date
         GROUP BY 2
        """,
        conn,
        params=(week_ending, week_ending, week_ending),
    )


def build_d10_complaints(conn: Any, week_ending: str) -> pd.DataFrame:
    """D10 — complaints per 1,000 claims + uphold rate."""
    return pd.read_sql(
        """
        SELECT %s::date AS week_ending,
               (SELECT count(*)::int FROM claims
                 WHERE "reportedDate" >= %s::date - interval '7 days'
                   AND "reportedDate" <  %s::date) AS claims,
               (SELECT count(*)::int FROM complaints
                 WHERE "createdAt" >= %s::date - interval '7 days'
                   AND "createdAt" <  %s::date) AS complaints,
               (SELECT count(*)::int FROM complaints
                 WHERE status = 'upheld'
                   AND "createdAt" >= %s::date - interval '7 days'
                   AND "createdAt" <  %s::date) AS upheld
        """,
        conn,
        params=(week_ending,) * 7,
    )


def build_d11_recovery_pipeline(conn: Any, week_ending: str) -> pd.DataFrame:
    """D11 — recovery pipeline expected value + ageing buckets."""
    return pd.read_sql(
        """
        SELECT %s::date AS week_ending,
               CASE
                 WHEN now()::date - "createdAt"::date <= 30 THEN '0-30d'
                 WHEN now()::date - "createdAt"::date <= 90 THEN '31-90d'
                 WHEN now()::date - "createdAt"::date <= 180 THEN '91-180d'
                 ELSE '180d+'
               END AS age_bucket,
               count(*)::int AS recoveries,
               sum(amount)::numeric(18,2) AS expected_value
          FROM claim_recoveries
         WHERE status NOT IN ('recovered','written_off')
         GROUP BY 2
        """,
        conn,
        params=(week_ending,),
    )


def build_d12_persistency(conn: Any, week_ending: str) -> pd.DataFrame:
    """D12 — lapse/persistency by product and policy-start vintage quarter."""
    return pd.read_sql(
        """
        SELECT %s::date AS week_ending,
               "coverageType" AS product_class,
               to_char(date_trunc('quarter', "startDate"), 'YYYY-"Q"Q') AS vintage,
               count(*)::int AS policies,
               count(*) FILTER (WHERE status IN ('lapsed','cancelled'))::int AS lapsed,
               round(count(*) FILTER (WHERE status IN ('lapsed','cancelled'))::numeric
                     / NULLIF(count(*), 0) * 100, 2) AS lapse_pct
          FROM policies
         WHERE "startDate" >= %s::date - interval '24 months'
         GROUP BY 2, 3
        """,
        conn,
        params=(week_ending, week_ending),
    )


MART_BUILDERS = {
    "d7_decline_mix": build_d7_decline_mix,
    "d8_eshare_gaming": build_d8_eshare_gaming,
    "d9_partner_stp": build_d9_partner_stp,
    "d10_complaints": build_d10_complaints,
    "d11_recovery_pipeline": build_d11_recovery_pipeline,
    "d12_persistency": build_d12_persistency,
}
