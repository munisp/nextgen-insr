---
owner: W17-B Graph Intelligence Squad
purpose: Claim-level fraud scoring over insurance knowledge-graph subgraphs
version: 1.0.0
validation_ref: services/model_governance/reports/gnn_v1.0.0.json
architecture: GraphSAGE-2L
input_dim: 16
hidden_dim: 32
output_dim: 1
created_at: 2026-12-02T00:00:00Z
---
# MODEL CARD — GNN Fraud Scorer

## Description
2-layer GraphSAGE model for binary fraud classification over insurance
knowledge-graph subgraphs. Nodes: Claim, Policy, Member, Device, BankAccount,
Agent, Garage. Edges: CLAIM_ON_POLICY, FILED_BY, OWNS_DEVICE, LINKED_ACCOUNT,
HANDLED_BY, REPAIRED_AT, SHARED_DEVICE, SHARED_ACCOUNT.

## Training Data
- **Primary**: lakehouse gold `claim_graph_features` (when present)
- **Fallback**: Postgres extract — real SQL:
  ```sql
  SELECT c.id, c.amount, c.status, c.claim_type, c.created_at,
         m.id as member_id, m.registration_date,
         p.id as policy_id, p.premium, p.product_id
  FROM claims c
  JOIN members m ON c.member_id = m.id
  JOIN policies p ON c.policy_id = p.id
  WHERE c.created_at > NOW() - INTERVAL '90 days'
  ```

## Validation
See `services/model_governance/reports/gnn_v1.0.0.json` for ART adversarial
robustness report (graph-perturbation: edge dropout/noise → score stability).

## Bi-directional Integration
- **GNN→FalkorDB**: `ScoreResponse` triggers write-back of `fraud_score`,
  `score_model_version`, `scored_at` as node properties so adjusters query
  in Cypher.
- **FalkorDB→GNN**: `ExportSubgraph` reads directly from FalkorDB (avoids
  re-extracting from Postgres).

## Neo4j Deferral
Neo4j profile activates when `FRAUD_INVESTIGATION_TEAM_SIZE > 2` (dedicated
analysts need GDS/Bloom). FalkorDB primary for ops cost.

## 2026-12-02 W17-B
