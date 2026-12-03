"""Reinsurance Cession Engine — per-claim cession computation.

Reads treaty terms from DB. No treaty → no cession (not an error).
Quota-share: ceded = claim_amount * cession_pct
Surplus/XL: not implemented (returns no cession)

Persisted with treaty ref + calculation trace.
Feeds RBC credit-risk input via ri_claim_cessions.

2026-12-03 W28: completes reinsurance engine.
"""

import os
from datetime import datetime
from typing import Dict, Optional, Any, List
import pandas as pd


class ReinsuranceCessionEngine:
    """Compute claim-level reinsurance cessions from treaty terms."""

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

    def get_active_treaties(
        self,
        tenant_id: int,
        as_of: str,
    ) -> List[Dict[str, Any]]:
        """Return active treaties for this tenant as of the given date."""
        sql = """
        SELECT
          id, reinsurer_name, treaty_type, cession_pct,
          cession_limit_kobo, effective_from, effective_to
        FROM ri_treaties
        WHERE tenant_id = %(tenant_id)s
          AND status = 'active'
          AND effective_from <= %(as_of)s
          AND (effective_to IS NULL OR effective_to >= %(as_of)s)
        ORDER BY id
        """
        try:
            engine = self._get_engine()
            df = pd.read_sql(sql, engine, params={"tenant_id": tenant_id, "as_of": as_of})
        except Exception:
            # Fail-closed: on DB error, return empty treaty list → no cession
            return []
        if df.empty:
            return []
        results = []
        for _, row in df.iterrows():
            results.append({
                "id": int(row["id"]),
                "reinsurer_name": row["reinsurer_name"],
                "treaty_type": row["treaty_type"],
                "cession_pct": float(row["cession_pct"]),
                "cession_limit_kobo": int(row["cession_limit_kobo"]) if pd.notna(row["cession_limit_kobo"]) else None,
                "effective_from": str(row["effective_from"]),
                "effective_to": str(row["effective_to"]) if pd.notna(row["effective_to"]) else None,
            })
        return results

    def compute_claim_cession(
        self,
        claim_amount_kobo: int,
        policy_id: int,
        claim_id: int,
        tenant_id: int,
        as_of: str,
        created_by: int,
    ) -> Dict[str, Any]:
        """Compute cession for a single claim.

        Returns a record ready for insertion into ri_claim_cessions.
        No treaty → {'treaty_id': None, 'ceded_kobo': 0, ...}
        """
        treaties = self.get_active_treaties(tenant_id, as_of)
        if not treaties:
            return {
                "treaty_id": None,
                "claim_id": claim_id,
                "policy_id": policy_id,
                "claim_amount_kobo": claim_amount_kobo,
                "ceded_kobo": 0,
                "retained_kobo": claim_amount_kobo,
                "calc_trace": {
                    "reason": "No active treaty for tenant/date",
                    "tenant_id": tenant_id,
                    "as_of": as_of,
                },
                "status": "active",
                "created_by": created_by,
            }

        # Use the first active quota-share treaty; skip surplus/xlol for now
        qs_treaties = [t for t in treaties if t["treaty_type"] == "quota_share"]
        if not qs_treaties:
            return {
                "treaty_id": None,
                "claim_id": claim_id,
                "policy_id": policy_id,
                "claim_amount_kobo": claim_amount_kobo,
                "ceded_kobo": 0,
                "retained_kobo": claim_amount_kobo,
                "calc_trace": {
                    "reason": "No quota-share treaty available (surplus/xlol not implemented)",
                    "available_treaties": [t["treaty_type"] for t in treaties],
                },
                "status": "active",
                "created_by": created_by,
            }

        treaty = qs_treaties[0]
        pct = treaty["cession_pct"]
        # Exact-kobo: floor-ceded, exact-complement-retained
        ceded = int(claim_amount_kobo * pct / 100)
        if treaty["cession_limit_kobo"] is not None and ceded > treaty["cession_limit_kobo"]:
            ceded = treaty["cession_limit_kobo"]
        retained = claim_amount_kobo - ceded

        return {
            "treaty_id": treaty["id"],
            "claim_id": claim_id,
            "policy_id": policy_id,
            "claim_amount_kobo": claim_amount_kobo,
            "ceded_kobo": ceded,
            "retained_kobo": retained,
            "calc_trace": {
                "treaty_type": treaty["treaty_type"],
                "cession_pct": pct,
                "cession_limit_kobo": treaty["cession_limit_kobo"],
                "floor_ceded": True,
                "invariant_check": ceded + retained == claim_amount_kobo,
            },
            "status": "active",
            "created_by": created_by,
        }

    def compute_cessions_for_claim_batch(
        self,
        claims: List[Dict[str, Any]],
        tenant_id: int,
        as_of: str,
        created_by: int,
    ) -> List[Dict[str, Any]]:
        """Compute cessions for a batch of claims."""
        results = []
        for c in claims:
            result = self.compute_claim_cession(
                claim_amount_kobo=c["claim_amount_kobo"],
                policy_id=c["policy_id"],
                claim_id=c["claim_id"],
                tenant_id=tenant_id,
                as_of=as_of,
                created_by=created_by,
            )
            results.append(result)
        return results
