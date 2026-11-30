"""Curve snapshot persistence (W5-D, 2026-11-30).

Persists an audit-trail copy of each validated NGN curve config to
``act_discount_curves`` (DDL: drizzle migration 0104_w5d_actuary_depth.sql,
owned by this wave) so every reserving/IFRS17 run can be traced to the
exact curve version it discounted with. The config FILE remains the
source of truth (the loader fail-closes on staleness); this table is the
trace, not the source.
"""

from __future__ import annotations

import json
from typing import Any, Protocol

from .ngn import NgnCurve


class CurveStore(Protocol):
    def insert_snapshot(self, record: dict[str, Any]) -> int: ...
    def get_snapshot(self, snapshot_id: int) -> dict[str, Any]: ...


class PgCurveStore:
    """PostgreSQL persistence (real psycopg2). DDL is NOT created here;
    the store fails closed if the table is missing."""

    def __init__(self, database_url: str, tenant_id: int | None = None) -> None:
        import psycopg2
        import psycopg2.extras

        self._conn = psycopg2.connect(database_url)
        self._conn.autocommit = True
        self._extras = psycopg2.extras
        self._tenant_id = tenant_id

    def insert_snapshot(self, record: dict[str, Any]) -> int:
        with self._conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO act_discount_curves
                    ("curveCode", currency, version, "asOf", method, points,
                     provenance, "tenantId")
                VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s)
                RETURNING id
                """,
                (
                    record["curve_code"],
                    record["currency"],
                    record["version"],
                    record["as_of"],
                    record["method"],
                    json.dumps(record["points"]),
                    json.dumps(record["provenance"]),
                    self._tenant_id,
                ),
            )
            return int(cur.fetchone()[0])

    def get_snapshot(self, snapshot_id: int) -> dict[str, Any]:
        with self._conn.cursor(cursor_factory=self._extras.RealDictCursor) as cur:
            cur.execute(
                "SELECT * FROM act_discount_curves WHERE id = %s", (snapshot_id,)
            )
            row = cur.fetchone()
            if row is None:
                raise KeyError(f"discount curve snapshot {snapshot_id} not found")
            return dict(row)


class InMemoryCurveStore:
    """Documented persistence-boundary double (repo test convention)."""

    def __init__(self) -> None:
        self._rows: dict[int, dict[str, Any]] = {}
        self._next_id = 1

    def insert_snapshot(self, record: dict[str, Any]) -> int:
        sid = self._next_id
        self._next_id += 1
        self._rows[sid] = dict(record, id=sid)
        return sid

    def get_snapshot(self, snapshot_id: int) -> dict[str, Any]:
        if snapshot_id not in self._rows:
            raise KeyError(f"discount curve snapshot {snapshot_id} not found")
        return dict(self._rows[snapshot_id])


def persist_snapshot(store: CurveStore, curve: NgnCurve) -> int:
    """Persist the audit-trail copy of a validated NGN curve."""
    return store.insert_snapshot(
        {
            "curve_code": curve.curve_code,
            "currency": "NGN",
            "version": curve.version,
            "as_of": curve.as_of,
            "method": curve.method,
            "points": [
                {
                    "tenorYears": p.tenor_years,
                    "yieldPct": p.yield_pct,
                    "observedAt": p.observed_at,
                    "source": p.source,
                    "derived": p.derived,
                }
                for p in curve.points
            ],
            "provenance": curve.provenance,
        }
    )
