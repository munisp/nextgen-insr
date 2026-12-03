"""Actuarial data source — REAL data from the platform Postgres DB.

HONESTY CONTRACT: every query returns what the DB contains. If the DB is
empty for a product line / period, the result is an empty DataFrame — never
fabricated. The caller (GLM trainer / IBNR builder) must check len(df) and
return INSUFFICIENT_DATA rather than train on synthetic data.

2026-12-06 W27: actuarial methods core, part 1 of 2.
"""

import os
import hashlib
import json
from typing import Optional
import pandas as pd
import numpy as np


class ActuarialDataSource:
    """Pull real claim and premium data from the platform DB."""

    def __init__(self, db_url: Optional[str] = None):
        self.db_url = db_url or os.getenv(
            "DATABASE_URL",
            "postgresql://postgres:postgres@localhost:5432/postgres",
        )
        self._engine = None

    def _get_engine(self):
        if self._engine is None:
            from sqlalchemy import create_engine
            self._engine = create_engine(self.db_url)
        return self._engine

    def inputs_hash(self, sql: str, params: tuple) -> str:
        """Deterministic hash of query + params for reproducibility."""
        payload = json.dumps({"sql": sql, "params": params}, sort_keys=True)
        return hashlib.sha256(payload.encode()).hexdigest()[:32]

    def get_claims_for_glm(
        self,
        product_line: str,
        period_start: str,
        period_end: str,
        min_rows: int = 30,
    ) -> pd.DataFrame:
        """Return claim-level data for GLM training.

        Columns: claim_id, policy_id, claim_type, incident_date,
                 reported_date, claimed_amount, paid_amount, status,
                 coverage_type, sum_insured, annual_premium.
        """
        sql = """
        SELECT
          c.id AS claim_id,
          c.policy_id,
          c.claim_type,
          c.incident_date,
          c.reported_date,
          c.claimed_amount,
          c.paid_amount,
          c.status,
          p.coverage_type,
          p.sum_insured,
          p.annual_premium
        FROM claims c
        INNER JOIN policies p ON c.policy_id = p.id
        WHERE p.coverage_type = %(product_line)s
          AND c.incident_date >= %(period_start)s
          AND c.incident_date <= %(period_end)s
        ORDER BY c.id
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={
            "product_line": product_line,
            "period_start": period_start,
            "period_end": period_end,
        })
        return df

    def get_premiums_for_glm(
        self,
        product_line: str,
        period_start: str,
        period_end: str,
    ) -> pd.DataFrame:
        """Return premium-level exposure data for GLM training."""
        sql = """
        SELECT
          p.id AS policy_id,
          p.coverage_type,
          p.sum_insured,
          p.annual_premium,
          p.start_date,
          p.end_date,
          pr.amount AS premium_paid,
          pr.paid_date
        FROM policies p
        LEFT JOIN premiums pr ON p.id = pr.policy_id
        WHERE p.coverage_type = %(product_line)s
          AND pr.status = 'paid'
          AND pr.paid_date >= %(period_start)s
          AND pr.paid_date <= %(period_end)s
        ORDER BY p.id
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={
            "product_line": product_line,
            "period_start": period_start,
            "period_end": period_end,
        })
        return df

    def get_claim_triangle(
        self,
        product_line: str,
        valuation_date: str,
        development_periods: int = 12,
    ) -> pd.DataFrame:
        """Return paid-loss triangle data: origin_year, dev_period, paid_amount.

        origin_year = year of incident_date
        dev_period  = months between incident_date and valuation_date, capped
        """
        sql = """
        SELECT
          c.id AS claim_id,
          c.policy_id,
          c.incident_date,
          c.paid_amount,
          c.status,
          p.coverage_type
        FROM claims c
        INNER JOIN policies p ON c.policy_id = p.id
        WHERE p.coverage_type = %(product_line)s
          AND c.incident_date <= %(valuation_date)s
        ORDER BY c.incident_date
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={
            "product_line": product_line,
            "valuation_date": valuation_date,
        })
        if df.empty:
            return df
        df["incident_date"] = pd.to_datetime(df["incident_date"])
        val_dt = pd.to_datetime(valuation_date)
        df["origin_year"] = df["incident_date"].dt.year
        df["dev_months"] = (
            (val_dt.year - df["incident_date"].dt.year) * 12
            + (val_dt.month - df["incident_date"].dt.month)
        )
        df["dev_period"] = df["dev_months"].clip(upper=development_periods)
        df["paid_amount"] = pd.to_numeric(df["paid_amount"], errors="coerce").fillna(0)
        return df

    def get_incurred_triangle(
        self,
        product_line: str,
        valuation_date: str,
        development_periods: int = 12,
    ) -> pd.DataFrame:
        """Return incurred-loss triangle data: claim paid + latest reserve.

        For each claim, incurred = paid_amount + current reserve.
        Current reserve = latest claim_reserves row for the claim.
        """
        sql = """
        SELECT
          c.id AS claim_id,
          c.policy_id,
          c.incident_date,
          c.paid_amount,
          c.status,
          p.coverage_type,
          COALESCE(
            (SELECT cr.reserve_amount
             FROM claim_reserves cr
             WHERE cr.claim_id = c.id
             ORDER BY cr.created_at DESC
             LIMIT 1),
            0
          ) AS latest_reserve
        FROM claims c
        INNER JOIN policies p ON c.policy_id = p.id
        WHERE p.coverage_type = %(product_line)s
          AND c.incident_date <= %(valuation_date)s
        ORDER BY c.incident_date
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={
            "product_line": product_line,
            "valuation_date": valuation_date,
        })
        if df.empty:
            return df
        df["incident_date"] = pd.to_datetime(df["incident_date"])
        val_dt = pd.to_datetime(valuation_date)
        df["origin_year"] = df["incident_date"].dt.year
        df["dev_months"] = (
            (val_dt.year - df["incident_date"].dt.year) * 12
            + (val_dt.month - df["incident_date"].dt.month)
        )
        df["dev_period"] = df["dev_months"].clip(upper=development_periods)
        df["paid_amount"] = pd.to_numeric(df["paid_amount"], errors="coerce").fillna(0)
        df["latest_reserve"] = pd.to_numeric(df["latest_reserve"], errors="coerce").fillna(0)
        df["incurred_amount"] = df["paid_amount"] + df["latest_reserve"]
        return df
