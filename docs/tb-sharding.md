# TigerBeetle Sharding Design (W4-B item 2 — 2026-11-30)

Status: **routing seam implemented; NO data split in this wave.** The
gateway (`ledger-gateway/`) ships the config-driven routing layer; the
platform keeps running one cluster until an operator supplies a shard map.

## Why

TigerBeetle is a single-consensus-group state machine: one cluster has one
write serialization point. The infra-audit verdict is that the current
bottleneck is the Node per-request path (fixed by the gateway), but the
cluster ceiling is real and must be designed for BEFORE it is hit —
retrofitting shard routing into money paths after the fact is how
double-post incidents happen.

## Shard key: account-class prefix

Accounts shard by **class**, not by hash, because the platform's transfers
are overwhelmingly intra-class (premium: pool→premium-pool; commission:
pool→agent-commission-N) and cross-class transfers map to platform pool
accounts that can be colocated:

| Prefix | Class | Examples |
| --- | --- | --- |
| `float-` | agent float accounts | `float-42` |
| `agent-commission-` | agent commission balances | `agent-commission-7` |
| `platform-` | platform pools (premium, claims, commission, fee, suspense, reinsurance, float master) | `platform-commission-pool` |
| (default) | everything else | settlement, reconciliation |

The platform pools MUST stay on the shard that serves the majority of
transfer classes they participate in (they are the hot counterparties);
`platform-*` is deliberately its own prefix so it can be placed
explicitly.

## Routing seam (implemented)

`ledger-gateway/internal/ledger/shard.go`:

- `SHARD_MAP_JSON={"float-":"tb1:3000","agent-commission-":"tb1:3000","platform-":"tb0:3000","default":"tb0:3000"}`
- Longest-prefix match; `"default"` is mandatory (fail-closed parse).
- The batcher groups each flush window **per cluster** — one
  `CreateTransfers` per cluster per flush, batching preserved per shard.
  (Shard keys that resolve to the SAME addresses are one atomic group —
  the atomicity boundary is the cluster, not the key.)
- **Cross-cluster transfers are rejected** (422 at the API, dated error):
  TB has no cross-cluster atomicity, and a silent half-post is the exact
  failure class this platform does not allow (see "cross-shard transfers"
  below for the honest plan).
- Nil map = everything routes to one implicit cluster: **bit-for-bit
  current behavior**.

## What a real cutover looks like (when a second cluster is provisioned)

TigerBeetle accounts **cannot migrate** between clusters — a u128 lives
and dies on one cluster. Honest consequences:

1. **New accounts only, on new prefixes.** Routing by prefix means
   accounts created after cutover land by prefix; but EXISTING accounts
   on existing prefixes must keep resolving to their original cluster.
   The cutover therefore introduces versioned prefixes for new accounts
   (`float2-`, etc.): the shard map is the version map —
   `{"float2-":"tb1","float-":"tb0","default":"tb0"}`. This is the honest
   cost of class-sharding an existing book; it is documented here so a
   future operator runbook cannot pretend a live migration is possible.
2. **Balance migration is a book entry, not a file move**: zeroing an old
   account and funding its successor is a pair of ordinary (audited)
   transfers through the saga path below, with the GL bridge (migration
   0100) recording the journals like any other money movement.
3. **Deterministic id mapping survives**: `AccountID()` hashes the string
   id; different prefixes → different u128s; no cross-cluster collision.

## Cross-shard transfers (the saga plan — NOT built)

When a transfer's legs must live on different clusters (e.g. payout from a
shard-0 pool to a shard-1 float account), the honest pattern is the one
this platform already uses everywhere else: **two TB transfers with a
compensation link** (the `withTbCompensation` saga, server/tbClient.ts):

1. debit source account → shard-local suspense account (cluster A);
2. debit shard-local suspense → credit destination (cluster B) — only
   after leg 1 commits durably;
3. leg-2 failure → reverse leg 1 (`<ref>-REV`), annotated rethrow.

The GL outbox bridge already journals both legs. This is deliberately NOT
implemented in this wave: the routing seam refuses cross-cluster
transfers fail-closed until the saga is built and tested against real
clusters.

## Sizing guidance (no fake numbers)

The only numbers measured in-sandbox are in the W4-B report (single-node,
THP disabled): ~3.4k TPS through the autobatching gateway under
concurrency-200 load, ~180 TPS serial-per-request HTTP. TigerBeetle's own
published single-cluster figures are far higher on real hardware; the
platform ceiling that matters HERE is per-op overhead, which scales
horizontally by adding gateway replicas (stateless; the ref registry's
last line of defense is the ledger itself — deterministic transfer ids
make retries converge regardless of which replica serves them). Shard
when ONE cluster's serialization point is the measured bottleneck — and
not before.
