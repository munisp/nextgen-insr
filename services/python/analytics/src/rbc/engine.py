"""RBC Capital Engine — NAICOM-style risk-based capital approximation.

Per-risk-category charges on real data. Factors are DATA in rbc_factor_versions,
versioned, not hardcoded constants.

RBC ratio = available_capital / required_capital

MONEY MATH: analytical computations use float internally (charges, ratios).
Any persisted monetary values must be converted to kobo-exact integers
(Math.round(val * 100)) at the persistence boundary. Never persist float money.

2026-12-03 W28: real capital engine.
"""

import os
import hashlib
import json
from datetime import datetime
from typing import Dict, Optional, Any
import pandas as pd
import numpy as np


class RbcEngine:
    """NAICOM-style RBC approximation.

    Required capital = sum(category_charge) where:
      underwriting_charge = NEP * underwriting_factor
      reserving_charge = total_reserves * reserving_factor
      credit_charge = (receivables + reinsurance_recoverable) * credit_factor
      market_charge = investment_assets * market_factor
      operational_charge = max(GWP * operational_factor, operational_floor)
    """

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

    def inputs_hash(self, as_of: str, factor_version_id: int, tenant_id: Optional[int]) -> str:
        payload = json.dumps({
            "as_of": as_of,
            "factor_version_id": factor_version_id,
            "tenant_id": tenant_id,
        }, sort_keys=True)
        return hashlib.sha256(payload.encode()).hexdigest()[:32]

    def get_factor_version(
        self,
        factor_version_id: int,
        tenant_id: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        """Load an active factor version."""
        sql = """
        SELECT
          id, version_name, underwriting_factor, reserving_factor,
          credit_factor, market_factor, operational_factor,
          operational_floor_kobo, status
        FROM rbc_factor_versions
        WHERE id = %(factor_version_id)s
          AND status = 'active'
        LIMIT 1
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={"factor_version_id": factor_version_id})
        if df.empty:
            return None
        row = df.iloc[0]
        return {
            "id": int(row["id"]),
            "version_name": row["version_name"],
            "underwriting_factor": float(row["underwriting_factor"]),
            "reserving_factor": float(row["reserving_factor"]),
            "credit_factor": float(row["credit_factor"]),
            "market_factor": float(row["market_factor"]),
            "operational_factor": float(row["operational_factor"]),
            "operational_floor_kobo": int(row["operational_floor_kobo"]),
            "status": row["status"],
        }

    def get_nep(self, as_of: str, tenant_id: Optional[int] = None) -> float:
        """Net earned premium = GWP - ceded_premium (approx from premiums table)."""
        sql = """
        SELECT COALESCE(SUM(pr.amount), 0) AS gwp
        FROM premiums pr
        INNER JOIN policies p ON pr.policy_id = p.id
        WHERE pr.status = 'paid'
          AND pr.paid_date <= %(as_of)s
        """
        params = {"as_of": as_of}
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params=params)
        gwp = float(df.iloc[0]["gwp"] or 0)
        # Approximate ceded from ri_cessions
        sql2 = """
        SELECT COALESCE(SUM(ceded_kobo), 0) / 100.0 AS ceded
        FROM ri_cessions
        WHERE status = 'active'
          AND created_at <= %(as_of)s
        """
        df2 = pd.read_sql(sql2, engine, params=params)
        ceded = float(df2.iloc[0]["ceded"] or 0)
        return max(0.0, gwp - ceded)

    def get_total_reserves(self, as_of: str, tenant_id: Optional[int] = None) -> float:
        """Total reserves = case reserves + IBNR."""
        # Case reserves
        sql = """
        SELECT COALESCE(SUM(latest_reserve), 0) AS case_reserves
        FROM (
          SELECT DISTINCT ON (c.id) cr.reserve_amount AS latest_reserve
          FROM claims c
          LEFT JOIN claim_reserves cr ON cr.claim_id = c.id
          WHERE c.incident_date <= %(as_of)s
            AND c.status IN ('notified', 'under_review', 'approved')
          ORDER BY c.id, cr.created_at DESC NULLS LAST
        ) sub
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={"as_of": as_of})
        case_reserves = float(df.iloc[0]["case_reserves"] or 0)
        # IBNR from latest approved run
        sql2 = """
        SELECT COALESCE(SUM(total_ibnr), 0) AS total_ibnr
        FROM act_ibnr_runs
        WHERE status = 'approved'
          AND valuation_date <= %(as_of)s
        """
        df2 = pd.read_sql(sql2, engine, params={"as_of": as_of})
        ibnr = float(df2.iloc[0]["total_ibnr"] or 0)
        return case_reserves + ibnr

    def get_receivables(self, as_of: str, tenant_id: Optional[int] = None) -> float:
        """Outstanding receivables (unpaid premiums)."""
        sql = """
        SELECT COALESCE(SUM(amount), 0) AS receivables
        FROM premiums
        WHERE status != 'paid'
          AND paid_date <= %(as_of)s
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={"as_of": as_of})
        return float(df.iloc[0]["receivables"] or 0)

    def get_reinsurance_recoverable(self, as_of: str, tenant_id: Optional[int] = None) -> float:
        """Reinsurance recoverable from claim cessions."""
        sql = """
        SELECT COALESCE(SUM(ceded_kobo), 0) / 100.0 AS recoverable
        FROM ri_claim_cessions
        WHERE status = 'active'
          AND created_at <= %(as_of)s
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={"as_of": as_of})
        return float(df.iloc[0]["recoverable"] or 0)

    def get_investment_assets(self, as_of: str, tenant_id: Optional[int] = None) -> float:
        """Investment assets (placeholder — would link to investment ledger)."""
        # Honest: no investment ledger exists yet, return 0
        return 0.0

    def get_gwp(self, as_of: str, tenant_id: Optional[int] = None) -> float:
        """Gross written premium."""
        sql = """
        SELECT COALESCE(SUM(amount), 0) AS gwp
        FROM premiums
        WHERE status = 'paid'
          AND paid_date <= %(as_of)s
        """
        engine = self._get_engine()
        df = pd.read_sql(sql, engine, params={"as_of": as_of})
        return float(df.iloc[0]["gwp"] or 0)

    def calculate_rbc(
        self,
        as_of: str,
        available_capital: float,
        factor_version_id: int,
        tenant_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Calculate NAICOM-style RBC.

        Returns INSUFFICIENT_DATA if no active factor version found.
        """
        factors = self.get_factor_version(factor_version_id, tenant_id)
        if factors is None:
            return {
                "status": "INSUFFICIENT_DATA",
                "reason": f"No active RBC factor version found for id={factor_version_id}",
            }

        nep = self.get_nep(as_of, tenant_id)
        total_reserves = self.get_total_reserves(as_of, tenant_id)
        receivables = self.get_receivables(as_of, tenant_id)
        reinsurance_recoverable = self.get_reinsurance_recoverable(as_of, tenant_id)
        investment_assets = self.get_investment_assets(as_of, tenant_id)
        gwp = self.get_gwp(as_of, tenant_id)

        uw_charge = nep * factors["underwriting_factor"]
        res_charge = total_reserves * factors["reserving_factor"]
        credit_charge = (receivables + reinsurance_recoverable) * factors["credit_factor"]
        market_charge = investment_assets * factors["market_factor"]
        op_charge = max(gwp * factors["operational_factor"], factors["operational_floor_kobo"] / 100.0)

        required_capital = uw_charge + res_charge + credit_charge + market_charge + op_charge
        rbc_ratio = available_capital / required_capital if required_capital > 0 else 0.0

        inputs_hash = self.inputs_hash(as_of, factor_version_id, tenant_id)
        code_version = os.getenv("GIT_COMMIT", "w28-unknown")

        return {
            "status": "completed",
            "as_of": as_of,
            "available_capital": round(available_capital, 2),
            "required_capital": round(required_capital, 2),
            "rbc_ratio": round(rbc_ratio, 4),
            "charges": {
                "underwriting": round(uw_charge, 2),
                "reserving": round(res_charge, 2),
                "credit": round(credit_charge, 2),
                "market": round(market_charge, 2),
                "operational": round(op_charge, 2),
            },
            "inputs": {
                "nep": round(nep, 2),
                "total_reserves": round(total_reserves, 2),
                "receivables": round(receivables, 2),
                "reinsurance_recoverable": round(reinsurance_recoverable, 2),
                "investment_assets": round(investment_assets, 2),
                "gwp": round(gwp, 2),
            },
            "factor_version": {
                "id": factors["id"],
                "name": factors["version_name"],
            },
            "inputs_hash": inputs_hash,
            "code_version": code_version,
        }
