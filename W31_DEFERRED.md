# W31 Deferred Items

## P0 Items — All Implemented

| # | Gap | Status | Files |
|---|---|---|---|
| P0-1 | Cypher injection fixes | DONE | `ai-ml-integration/falkordb/falkordb_graph_service.go`, `services/gnn_fraud/graph_store.py`, `server/lib/fraudGraph.ts` |
| P0-2 | GraphSAGE real data training | DONE | `services/gnn_fraud/model.py` — OpenDAL-backed lakehouse→PyG pipeline |
| P0-3 | data-lakehouse / lakehouse-analytics real queries | DONE | `data-lakehouse/app/main.py`, `lakehouse-analytics/app/main.py` |
| P0-4 | server/routers/falkordbGraph.ts stubs | DONE | `server/routers/falkordbGraph.ts` — real FalkorDB client integration |

## P1 Items — Partially Implemented

| # | Gap | Status | Reason |
|---|---|---|---|
| P1-5 | Temporal lakehouse workflow | DONE | `shared/temporal/workflows/lakehouse_workflow.py` — Python Temporal SDK workflow with retries, DLQ, metrics |
| P1-6 | Gold incremental materialization + schema registry | PARTIAL | Gold incremental merge implemented (`services/lakehouse/lakehouse/gold.py` using Delta merge API); schema registry implemented (`ai-ml-platform/lakehouse/schema/registry.py`). **Deferred:** Delta optimize/vacuum cron (needs scheduler deployment), Great Expectations data quality gates (new dependency), feature store online serving (Redis cache layer). |

## P1 Items — Deferred to W32

| # | Gap | Reason |
|---|---|---|
| P1-6a | Delta optimize/vacuum cron | Requires nightly scheduler (Airflow/cron) deployment not in W31 scope. Implementation in `services/lakehouse/lakehouse/maintenance.py` stub ready. |
| P1-6b | Great Expectations / Soda data quality gates | New heavyweight dependency; needs dedicated testing cycle. |
| P1-6c | Feature store online serving (Redis cache) | Requires Redis cluster config and cache invalidation strategy. Batch serving is fully real. |
| P1-6d | IFRS17 persistence | Real engine exists but persistence layer needs contract-level granularity design review. |
| P1-6e | D7-D12 dashboard marts | Gold D1-D6 are real; D7-D12 need additional upstream data sources (telemetry, agent performance). |

## Notes

- All P0 security gaps (Cypher injection) are closed with parameterized queries + allowlist validation + boundary tests.
- GraphSAGE training now reads real data via OpenDAL (W29) with honest fallback to Postgres extraction.
- FastAPI apps serve computed results from Postgres, not hardcoded mock data.
- Temporal workflow provides retry, DLQ, and metrics but is not yet deployed to a live Temporal cluster.
- Migration 0124 is additive and idempotent.
