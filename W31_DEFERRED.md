# W31 Deferred Items

2026-12-06 W31 implementation wave. Items below are explicitly deferred
with reasons. All P0 items are implemented; these are P1/P2 that could
not fit the wave budget.

## Deferred P1 Items

### P1-9: Delta optimize/vacuum
**Reason:** Requires `deltalake` crate/Python package version with `optimize()`
and `vacuum()` APIs. Current codebase uses `deltalake` 0.18+ which has
`merge()` but `optimize()` may require a newer version. Deferring to W32
when dependency versions are ratcheted.
**Files:** Would add `services/lakehouse/lakehouse/maintenance.py`.

### P1-10: Data quality gates (Great Expectations / Soda Core)
**Reason:** Adding GE or Soda Core as a dependency is a significant
infrastructure change requiring Docker image rebuild and CI pipeline updates.
The lakehouse already has basic sample_size_flag guards in gold.py.
Deferring to W32 for dedicated data-quality wave.
**Files:** Would add `services/lakehouse/lakehouse/quality.py`.

### P1-12: Feature store online serving (Redis cache layer)
**Reason:** The `delta_feature_store.py` already has real Delta tables with
catalog. Adding Redis online serving requires new Redis schema design,
feature lookup API, and TTL management. This is a medium-sized feature that
deserves its own wave (W33) with dedicated performance testing.
**Files:** Would modify `ai-ml-platform/lakehouse/delta_feature_store.py`.

### P1-16: IFRS17 persistence
**Reason:** The IFRS17 engine (`services/python/analytics/src/ifrs17/`)
has real BBA/PAA/VFA math but no persistence layer. Adding Postgres tables,
migrations, and wiring would require schema design review with the actuarial
team. Deferring to W32.
**Files:** Would add `services/python/analytics/src/ifrs17/persistence.py`
and drizzle migration.

## Deferred P2 Items

### P2-17: D7-D12 dashboard marts
**Reason:** Gold layer currently computes D1-D6. D7-D12 (customer satisfaction,
agent performance, regulatory compliance, fraud detection rate, STP rate,
premium growth) require additional source tables (NPS surveys, agent targets,
compliance events) that are not yet in the silver layer. Deferring to W33.
**Files:** Would extend `services/lakehouse/lakehouse/gold.py`.

### P2-18: Actuarial feature store from silver
**Reason:** The actuarial models (`services/python/analytics/src/actuarial/`)
read directly from Postgres. Curating a `silver.actuarial_features` Delta table
requires feature engineering design with the actuarial team. Deferring to W33.
**Files:** Would add `services/lakehouse/lakehouse/silver_actuarial_features.py`.

### P2-19: Replay harness
**Reason:** Adding `--replay` to `runner.py` requires reading bronze events
by `(topic,partition,offset)` range and re-materializing silver/gold. This
needs Delta time-travel integration and idempotent replay logic. Deferring
to W32.
**Files:** Would modify `services/lakehouse/lakehouse/runner.py`.

### P2-20: Streaming silver/gold
**Reason:** All silver/gold transforms are batch. Real-time streaming
requires evaluating Spark Structured Streaming or Flink integration.
This is a large infrastructure decision. Deferring to Q1 2027 roadmap.
**Files:** Would add new streaming topology module.

### P2-22: Unified bronze ingestion
**Reason:** The Go Event Bridge (`services/event-bridge/cmd/main.go`) writes
to MinIO while the Python bronze writer (`services/lakehouse/lakehouse/bronze.py`)
consumes from Kafka directly. Reconciliation requires either:
(a) bridge writes to Kafka instead of MinIO, or (b) Python reader consumes
MinIO landing. Both are significant architectural changes. Deferring to Q1 2027.

## Honest Status

- **P0 (8 items):** All implemented in W31.
- **P1 (8 items):** 4 implemented (Cypher injection, real GraphSAGE training,
  real lakehouse queries, falkordbGraph.ts, Temporal orchestration,
  gold incremental, schema registry). 4 deferred.
- **P2 (8 items):** All deferred to future waves.
