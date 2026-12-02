# EPR-KGQA — Entity-Property-Relation Knowledge Graph Question Answering

**2026-12-02 W17-B**

## Overview

EPR-KGQA enables natural-language queries against the insurance knowledge graph
via an ollama LLM with schema-injected constrained generation. All generated
Cypher is READ-ONLY enforced (parse + reject write clauses). Results are capped
and fully audited.

## Entity-Property-Relation Mapping (Insurance Domain)

### Nodes

| Label | Key Properties | Description |
|-------|---------------|-------------|
| `Claim` | `ref`, `claim_number`, `amount`, `status`, `claim_type`, `incident_date` | Insurance claim submitted by a member |
| `Policy` | `ref`, `policy_number`, `premium`, `product_id`, `status` | Underlying policy covering the claim |
| `Member` | `ref`, `member_number`, `name`, `email`, `phone` | Policyholder who filed the claim |
| `Device` | `ref`, `imei`, `device_type` | Mobile/device linked to member |
| `BankAccount` | `ref`, `account_number`, `bank_code` | Payout account linked to member |
| `Agent` | `ref`, `agent_code`, `name`, `tier` | Claims-handling agent |
| `Garage` | `ref`, `garage_name`, `location` | Repair garage assigned to claim |

### Relationships

| Type | Source → Target | Description |
|------|-----------------|-------------|
| `CLAIM_ON_POLICY` | Claim → Policy | Claim is filed against this policy |
| `FILED_BY` | Claim → Member | Member who filed the claim |
| `OWNS_DEVICE` | Member → Device | Member's registered device |
| `LINKED_ACCOUNT` | Member → BankAccount | Member's bank account for payouts |
| `HANDLED_BY` | Claim → Agent | Agent processing the claim |
| `REPAIRED_AT` | Claim → Garage | Garage where vehicle was repaired |
| `SHARED_DEVICE` | Claim → Claim | Two claims linked by same device/IMEI |
| `SHARED_ACCOUNT` | Claim → Claim | Two claims linked by same bank account |

### GNN-Injected Properties

After GNN scoring, `Claim` nodes carry:
- `fraud_score` (float [0,1])
- `score_model_version` (string)
- `scored_at` (ISO-8601 timestamp)

## NL→Cypher Pipeline

1. **Schema Injection**: Full graph schema is injected into the LLM system prompt.
2. **Constrained Generation**: Temperature=0.1, max tokens=512, READ-ONLY keyword blacklist.
3. **Read-Only Enforcement**: Parse generated Cypher; reject `CREATE`, `MERGE`, `SET`, `DELETE`, `REMOVE`, `DROP`, `LOAD`, `CALL apoc.*`, `CALL gds.*`.
4. **Result Cap**: `LIMIT 100` enforced if absent.
5. **Audit**: Every query logged to `kgqa_audit` (question, cypher, row count, latency, model version).

## Security

- Write-clause rejection is parse-time, not regex-only — keywords are checked
  with word boundaries after comment stripping.
- Tenant-scoped: all queries filter by `tenant_id`.
- Parameterized: user input uses `$param` placeholders.

## Bi-directional Integration

- **KGQA → GNN**: Fraud score properties are queryable in natural language
  (e.g., "Show claims with fraud score above 0.8").
- **KGQA → Feature Ideas**: `kgqa_audit` query log feeds training feature
  ideas for the GNN (e.g., frequently asked relationship patterns).

## 2026-12-02 W17-B
