"""IFRS 17 measurement persistence (W5-D, 2026-11-30).

Persists GMM measurements to ``act_ifrs17_measurements`` (DDL: drizzle
migration 0104_w5d_actuary_depth.sql, owned by this wave). Pg store is
real psycopg2 (repo convention); the InMemory store is the documented
test/local double. Measurements insert as status 'draft' - an IFRS 17
measurement used in reporting goes through the finance sign-off process
outside this module; nothing here self-approves.
"""

from __future__ import annotations

import json
from typing import Any, Protocol

from .measurement import GmmMeasurement


class Ifrs17Store(Protocol):
    def insert_measurement(self, record: dict[str, Any]) -> int: ...
    def get_measurement(self, measurement_id: int) -> dict[str, Any]: ...


class PgIfrs17Store:
    """PostgreSQL persistence (real psycopg2). DDL is NOT created here;
    the store fails closed if the table is missing."""

    def __init__(self, database_url: str, tenant_id: int | None = None) -> None:
        import psycopg2
        import psycopg2.extras

        self._conn = psycopg2.connect(database_url)
        self._conn.autocommit = True
        self._extras = psycopg2.extras
        self._tenant_id = tenant_id

    def insert_measurement(self, record: dict[str, Any]) -> int:
        with self._conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO act_ifrs17_measurements
                    ("groupCode", "asOf", bel, ra, csm, "lossComponent",
                     onerous, "raTechnique", "raConfidence", "csmSchedule",
                     "curveCode", "curveVersion", status, "assumptionSetId",
                     "tenantId")
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s, %s, %s)
                RETURNING id
                """,
                (
                    record["group_code"],
                    record["as_of"],
                    record["bel"],
                    record["ra"],
                    record["csm"],
                    record["loss_component"],
                    record["onerous"],
                    record["ra_technique"],
                    record.get("ra_confidence"),
                    json.dumps(record.get("csm_schedule") or []),
                    record.get("curve_code"),
                    record.get("curve_version"),
                    "draft",
                    record.get("assumption_set_id"),
                    self._tenant_id,
                ),
            )
            return int(cur.fetchone()[0])

    def get_measurement(self, measurement_id: int) -> dict[str, Any]:
        with self._conn.cursor(cursor_factory=self._extras.RealDictCursor) as cur:
            cur.execute(
                "SELECT * FROM act_ifrs17_measurements WHERE id = %s", (measurement_id,)
            )
            row = cur.fetchone()
            if row is None:
                raise KeyError(f"ifrs17 measurement {measurement_id} not found")
            return dict(row)


class InMemoryIfrs17Store:
    """Documented persistence-boundary double (repo test convention)."""

    def __init__(self) -> None:
        self._rows: dict[int, dict[str, Any]] = {}
        self._next_id = 1

    def insert_measurement(self, record: dict[str, Any]) -> int:
        mid = self._next_id
        self._next_id += 1
        self._rows[mid] = dict(record, id=mid, status="draft")
        return mid

    def get_measurement(self, measurement_id: int) -> dict[str, Any]:
        if measurement_id not in self._rows:
            raise KeyError(f"ifrs17 measurement {measurement_id} not found")
        return dict(self._rows[measurement_id])


def persist_measurement(
    store: Ifrs17Store,
    measurement: GmmMeasurement,
    *,
    csm_schedule: list[dict[str, float]] | None = None,
    curve_code: str | None = None,
    curve_version: str | None = None,
    assumption_set_id: int | None = None,
) -> int:
    """Persist one GMM measurement (draft)."""
    return store.insert_measurement(
        {
            "group_code": measurement.group_code,
            "as_of": measurement.as_of,
            "bel": measurement.bel,
            "ra": measurement.ra,
            "csm": measurement.csm_initial,
            "loss_component": measurement.loss_component,
            "onerous": measurement.onerous,
            "ra_technique": measurement.ra_technique,
            "ra_confidence": measurement.ra_confidence_disclosed,
            "csm_schedule": csm_schedule,
            "curve_code": curve_code,
            "curve_version": curve_version,
            "assumption_set_id": assumption_set_id,
        }
    )
