"""Simulator persistence (W5-D, 2026-11-30).

Persists simulation runs to ``act_sim_runs`` (DDL: drizzle migration
0104_w5d_actuary_depth.sql, owned by this wave). Pg store is real
psycopg2, matching the repo's reserve/capital job convention; the
InMemory store is the documented test/local double (same convention as
InMemoryReserveRunStore / InMemoryCapitalRunStore) - it never sits on a
production path.

Every persisted record carries the simulation labels verbatim from
simulator.product.SIMULATION_LABELS: a sim run can never be mistaken for
a filed rate or an approved reserve/capital run. Status lifecycle is
deliberately flat (``completed`` at insert): there is NO approval flow
for simulations because there is nothing to approve - they are analyses,
not filings.
"""

from __future__ import annotations

import json
from typing import Any, Protocol


class SimRunStore(Protocol):
    """Persistence boundary for simulation runs."""

    def insert_sim_run(self, record: dict[str, Any]) -> int: ...
    def get_sim_run(self, sim_run_id: int) -> dict[str, Any]: ...


class PgSimRunStore:
    """PostgreSQL persistence (real psycopg2) for act_sim_runs. DDL is NOT
    created here; the store fails closed if the table is missing."""

    def __init__(self, database_url: str, tenant_id: int | None = None) -> None:
        import psycopg2
        import psycopg2.extras

        self._conn = psycopg2.connect(database_url)
        self._conn.autocommit = True
        self._extras = psycopg2.extras
        self._tenant_id = tenant_id

    def insert_sim_run(self, record: dict[str, Any]) -> int:
        with self._conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO act_sim_runs
                    ("simType", "productLine", "asOf", spec, results,
                     "nPaths", seed, labels, status, "createdBy", "tenantId")
                VALUES (%s, %s, %s, %s::jsonb, %s::jsonb, %s, %s, %s::jsonb, %s, %s, %s)
                RETURNING id
                """,
                (
                    record["sim_type"],
                    record["product_line"],
                    record["as_of"],
                    json.dumps(record["spec"]),
                    json.dumps(record["results"]),
                    record.get("n_paths"),
                    record.get("seed"),
                    json.dumps(record["labels"]),
                    "completed",
                    record.get("created_by"),
                    self._tenant_id,
                ),
            )
            return int(cur.fetchone()[0])

    def get_sim_run(self, sim_run_id: int) -> dict[str, Any]:
        with self._conn.cursor(cursor_factory=self._extras.RealDictCursor) as cur:
            cur.execute("SELECT * FROM act_sim_runs WHERE id = %s", (sim_run_id,))
            row = cur.fetchone()
            if row is None:
                raise KeyError(f"sim run {sim_run_id} not found")
            return dict(row)


class InMemorySimRunStore:
    """Documented persistence-boundary double for tests/local dry-runs
    (repo convention); stores results already computed by the real
    kernels - never computes anything itself."""

    def __init__(self) -> None:
        self._runs: dict[int, dict[str, Any]] = {}
        self._next_id = 1

    def insert_sim_run(self, record: dict[str, Any]) -> int:
        run_id = self._next_id
        self._next_id += 1
        self._runs[run_id] = dict(record, id=run_id, status="completed")
        return run_id

    def get_sim_run(self, sim_run_id: int) -> dict[str, Any]:
        if sim_run_id not in self._runs:
            raise KeyError(f"sim run {sim_run_id} not found")
        return dict(self._runs[sim_run_id])


def persist_simulation(
    store: SimRunStore,
    result: dict[str, Any],
    *,
    spec: dict[str, Any],
    product_line: str,
    as_of: str,
    created_by: str | None = None,
) -> int:
    """Persist one simulator result. The simulation labels are taken from
    the RESULT (which the simulator itself set) and the record is
    rejected if they are absent - persisting an unlabelled simulation is
    a labelling bug and fails closed."""
    labels = result.get("labels")
    if not labels or labels.get("simulation") is not True:
        raise ValueError(
            "refusing to persist a simulation result without "
            "labels.simulation == True (honest-labelling gate)"
        )
    return store.insert_sim_run(
        {
            "sim_type": result["simType"],
            "product_line": product_line,
            "as_of": as_of,
            "spec": spec,
            "results": result,
            "n_paths": (result.get("kernel") or {}).get("n_paths"),
            "seed": (result.get("kernel") or {}).get("seed"),
            "labels": labels,
            "created_by": created_by,
        }
    )
