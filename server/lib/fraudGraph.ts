/**
 * fraudGraph.ts — FalkorDB TypeScript client for insurance fraud graph.
 * 2026-12-03 W31
 *
 * Provides: upsertClaimGraph (claim, policy, member, device/imei, bank account
 * ref, agent, garage nodes + relationships), getFraudRingSignals (shared-device
 * count, shared-account count, agent-claim density, garage density).
 *
 * SECURITY: All Cypher queries are parameterized. Labels/rel-types validated
 * against strict allowlists before interpolation (labels/rel-types cannot be
 * parameterized in Cypher).
 *
 * FAIL-CLOSED: UNAVAILABLE on connect error — never fabricated scores.
 * Graph loader consumes kg_entity_staging (from W17-A) or local fixture
 * when absent.
 *
 * BI-DIRECTIONAL:
 *   - GNN→FalkorDB: scores written back as node properties (fraud_score,
 *     score_model_version, scored_at) — readable by adjusters in Cypher.
 *   - FalkorDB→GNN: subgraph export endpoint (see gnn-fraud server) reads
 *     directly from FalkorDB.
 */

import { createRequire } from "node:module";

import { TRPCError } from "@trpc/server";

// Minimal local interfaces for the optional falkordb driver.
// Zero runtime effect — purely enables typed usage below.
interface FalkorGraph {
  query(q: string, params?: Record<string, unknown>): Promise<{ result_set: unknown[][] }>;
}

interface FalkorDBClient {
  select_graph(name: string): FalkorGraph;
}

interface FalkorDBCtor {
  new (url: string): FalkorDBClient;
  from_url?(url: string): FalkorDBClient;
}

// 2026-12-03 W31: falkordb is an OPTIONAL runtime dependency — it is deliberately
// absent from package.json. Probe via createRequire (no tsc/eslint module resolution).
const nodeRequire = createRequire(import.meta.url);
let falkordbAvailable = false;
let falkorDBCtor: FalkorDBCtor | undefined;
try {
  const mod: unknown = nodeRequire("falkordb");
  if (
    typeof mod === "function" ||
    (typeof mod === "object" && mod !== null)
  ) {
    const ctor =
      (typeof mod === "object" && "FalkorDB" in mod)
        ? (mod as Record<string, unknown>).FalkorDB
        : (typeof mod === "object" && "default" in mod)
          ? (mod as Record<string, unknown>).default
          : mod;
    if (typeof ctor === "function") {
      falkorDBCtor = ctor as FalkorDBCtor;
      falkordbAvailable = true;
    }
  }
} catch {
  falkordbAvailable = false;
}

// 2026-12-03 W31: strict allowlists for Cypher identifiers that cannot be
// parameterized (labels, relationship types, property keys).
const VALID_LABEL_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const VALID_RELTYPE_RE = /^[A-Z_][A-Z0-9_]*$/;
const VALID_REF_RE = /^[A-Za-z0-9_\-:.]+$/;

function validateRef(ref: string): void {
  if (!ref || !VALID_REF_RE.test(ref)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid ref/id: ${ref}`,
    });
  }
}

function validateLabel(label: string): void {
  if (!VALID_LABEL_RE.test(label)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid Cypher label: ${label}`,
    });
  }
}

function validateRelType(relType: string): void {
  if (!VALID_RELTYPE_RE.test(relType)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid Cypher relationship type: ${relType}`,
    });
  }
}

export interface ClaimGraphInput {
  tenantId: string;
  claimRef: string;
  claimNumber: string;
  amount: number;
  claimType: string;
  status: string;
  incidentDate?: string;
  policyRef: string;
  policyNumber: string;
  premium: number;
  productId: string;
  memberRef: string;
  memberName: string;
  memberEmail?: string;
  memberPhone?: string;
  deviceImei?: string;
  deviceType?: string;
  bankAccountRef?: string;
  bankAccountNumber?: string;
  bankCode?: string;
  agentRef?: string;
  agentCode?: string;
  agentName?: string;
  agentTier?: string;
  garageRef?: string;
  garageName?: string;
  garageLocation?: string;
}

export interface FraudRingSignals {
  sharedDeviceCount: number;
  sharedAccountCount: number;
  agentClaimDensity: number; // claims per agent
  garageDensity: number; // claims per garage
  ringScore: number; // composite [0,1]
  entityRefs: string[];
}

export interface FraudGraphMetrics {
  nodeCount: number;
  edgeCount: number;
  claimCount: number;
}

function config() {
  const url = process.env.FALKORDB_URL ?? "redis://localhost:6379";
  const graphName = process.env.FALKORDB_GRAPH ?? "fraud_graph";
  return { url, graphName };
}

function ensureClient() {
  if (!falkordbAvailable || !falkorDBCtor) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message:
        "falkordb_unavailable: falkordb npm package not installed (install falkordb@7.1.1 or run in Docker)",
    });
  }
  const { url, graphName } = config();
  try {
    const db = falkorDBCtor.from_url
      ? falkorDBCtor.from_url(url)
      : new falkorDBCtor(url);
    return { db, graphName };
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_connect_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * Upsert a claim-centric subgraph into FalkorDB.
 * Caller-tenant scoped: every node carries tenant_id property.
 * 2026-12-03 W31: fully parameterized Cypher; labels validated against allowlist.
 */
export async function upsertClaimGraph(input: ClaimGraphInput): Promise<void> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);

  // Validate all identifiers
  validateRef(input.tenantId);
  validateRef(input.claimRef);
  validateRef(input.policyRef);
  validateRef(input.memberRef);
  if (input.deviceImei) validateRef(input.deviceImei);
  if (input.bankAccountRef) validateRef(input.bankAccountRef);
  if (input.agentRef) validateRef(input.agentRef);
  if (input.garageRef) validateRef(input.garageRef);

  const params: Record<string, unknown> = {
    tenant_id: input.tenantId,
    claim_ref: input.claimRef,
    claim_number: input.claimNumber,
    amount: input.amount,
    claim_type: input.claimType,
    status: input.status,
    policy_ref: input.policyRef,
    policy_number: input.policyNumber,
    premium: input.premium,
    product_id: input.productId,
    member_ref: input.memberRef,
    member_name: input.memberName,
  };

  // Build parameterized Cypher
  let query = `
    MERGE (c:Claim {ref: $claim_ref, tenant_id: $tenant_id})
    SET c.claim_number = $claim_number,
        c.amount = $amount,
        c.claim_type = $claim_type,
        c.status = $status
  `;

  if (input.incidentDate) {
    params.incident_date = input.incidentDate;
    query += `\n    SET c.incident_date = $incident_date`;
  }

  query += `
    MERGE (p:Policy {ref: $policy_ref, tenant_id: $tenant_id})
    SET p.policy_number = $policy_number,
        p.premium = $premium,
        p.product_id = $product_id
    MERGE (c)-[:CLAIM_ON_POLICY]->(p)

    MERGE (m:Member {ref: $member_ref, tenant_id: $tenant_id})
    SET m.name = $member_name
  `;

  if (input.memberEmail) {
    params.member_email = input.memberEmail;
    query += `\n    SET m.email = $member_email`;
  }
  if (input.memberPhone) {
    params.member_phone = input.memberPhone;
    query += `\n    SET m.phone = $member_phone`;
  }
  query += `\n    MERGE (c)-[:FILED_BY]->(m)`;

  if (input.deviceImei) {
    params.device_imei = input.deviceImei;
    params.device_ref = input.deviceImei;
    query += `
      MERGE (d:Device {ref: $device_ref, tenant_id: $tenant_id})
      SET d.imei = $device_imei
    `;
    if (input.deviceType) {
      params.device_type = input.deviceType;
      query += `\n      SET d.device_type = $device_type`;
    }
    query += `\n      MERGE (m)-[:OWNS_DEVICE]->(d)`;
  }

  if (input.bankAccountRef) {
    params.bank_account_ref = input.bankAccountRef;
    params.bank_account_number = input.bankAccountNumber ?? "";
    params.bank_code = input.bankCode ?? "";
    query += `
      MERGE (b:BankAccount {ref: $bank_account_ref, tenant_id: $tenant_id})
      SET b.account_number = $bank_account_number,
          b.bank_code = $bank_code
      MERGE (m)-[:LINKED_ACCOUNT]->(b)
    `;
  }

  if (input.agentRef) {
    params.agent_ref = input.agentRef;
    params.agent_code = input.agentCode ?? "";
    params.agent_name = input.agentName ?? "";
    query += `
      MERGE (a:Agent {ref: $agent_ref, tenant_id: $tenant_id})
      SET a.agent_code = $agent_code,
          a.name = $agent_name
    `;
    if (input.agentTier) {
      params.agent_tier = input.agentTier;
      query += `\n      SET a.tier = $agent_tier`;
    }
    query += `\n      MERGE (c)-[:HANDLED_BY]->(a)`;
  }

  if (input.garageRef) {
    params.garage_ref = input.garageRef;
    params.garage_name = input.garageName ?? "";
    query += `
      MERGE (gr:Garage {ref: $garage_ref, tenant_id: $tenant_id})
      SET gr.garage_name = $garage_name
    `;
    if (input.garageLocation) {
      params.garage_location = input.garageLocation;
      query += `\n      SET gr.location = $garage_location`;
    }
    query += `\n      MERGE (c)-[:REPAIRED_AT]->(gr)`;
  }

  try {
    await g.query(query, params);
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_query_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

function _computeFraudRingSignals(
  row: unknown[],
  entityRefs: string[]
): FraudRingSignals {
  const claimCount = (row[0] as number) || 1;
  const deviceCount = (row[1] as number) || 0;
  const accountCount = (row[2] as number) || 0;
  const agentCount = (row[3] as number) || 0;
  const garageCount = (row[4] as number) || 0;

  const sharedDeviceCount = Math.max(0, deviceCount - claimCount);
  const sharedAccountCount = Math.max(0, accountCount - claimCount);
  const agentClaimDensity = claimCount / Math.max(1, agentCount);
  const garageDensity = claimCount / Math.max(1, garageCount);

  // Simple composite ring score
  const ringScore = Math.min(
    1.0,
    (sharedDeviceCount * 0.3 + sharedAccountCount * 0.3 + (agentClaimDensity > 5 ? 0.2 : 0) + (garageDensity > 5 ? 0.2 : 0)) /
      Math.max(1, claimCount)
  );

  return {
    sharedDeviceCount,
    sharedAccountCount,
    agentClaimDensity,
    garageDensity,
    ringScore,
    entityRefs,
  };
}

/**
 * Compute fraud ring signals for a set of entity references.
 * Returns ring metrics: shared-device count, shared-account count,
 * agent-claim density, garage density.
 * 2026-12-03 W31: fully parameterized Cypher.
 */
export async function getFraudRingSignals(
  tenantId: string,
  entityRefs: string[]
): Promise<FraudRingSignals> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);

  validateRef(tenantId);
  for (const ref of entityRefs) {
    validateRef(ref);
  }

  const query = `
    MATCH (c:Claim)
    WHERE c.ref IN $refs AND c.tenant_id = $tenant_id

    OPTIONAL MATCH (c)-[:FILED_BY]->(m:Member)-[:OWNS_DEVICE]->(d:Device)
    WITH c, collect(DISTINCT d.ref) AS devices

    OPTIONAL MATCH (c)-[:FILED_BY]->(m2:Member)-[:LINKED_ACCOUNT]->(b:BankAccount)
    WITH c, devices, collect(DISTINCT b.ref) AS accounts

    OPTIONAL MATCH (c)-[:HANDLED_BY]->(a:Agent)
    WITH c, devices, accounts, collect(DISTINCT a.ref) AS agents

    OPTIONAL MATCH (c)-[:REPAIRED_AT]->(gr:Garage)
    WITH c, devices, accounts, agents, collect(DISTINCT gr.ref) AS garages

    RETURN
      count(DISTINCT c) AS claim_count,
      size(devices) AS device_count,
      size(accounts) AS account_count,
      size(agents) AS agent_count,
      size(garages) AS garage_count
  `;

  let result: { result_set: unknown[][] };
  try {
    result = await g.query(query, { tenant_id: tenantId, refs: entityRefs });
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_query_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (!result.result_set || result.result_set.length === 0) {
    return {
      sharedDeviceCount: 0,
      sharedAccountCount: 0,
      agentClaimDensity: 0,
      garageDensity: 0,
      ringScore: 0,
      entityRefs,
    };
  }

  return _computeFraudRingSignals(result.result_set[0], entityRefs);
}

/**
 * Compute fraud ring signals across ALL claims for a tenant.
 * 2026-12-06 W31-rev2: no-refs variant of getFraudRingSignals.
 * Uses the same aggregation pipeline but omits the c.ref IN $refs filter.
 */
export async function getTenantFraudRingSignals(
  tenantId: string
): Promise<FraudRingSignals> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);

  validateRef(tenantId);

  const query = `
    MATCH (c:Claim)
    WHERE c.tenant_id = $tenant_id

    OPTIONAL MATCH (c)-[:FILED_BY]->(m:Member)-[:OWNS_DEVICE]->(d:Device)
    WITH c, collect(DISTINCT d.ref) AS devices

    OPTIONAL MATCH (c)-[:FILED_BY]->(m2:Member)-[:LINKED_ACCOUNT]->(b:BankAccount)
    WITH c, devices, collect(DISTINCT b.ref) AS accounts

    OPTIONAL MATCH (c)-[:HANDLED_BY]->(a:Agent)
    WITH c, devices, accounts, collect(DISTINCT a.ref) AS agents

    OPTIONAL MATCH (c)-[:REPAIRED_AT]->(gr:Garage)
    WITH c, devices, accounts, agents, collect(DISTINCT gr.ref) AS garages

    RETURN
      count(DISTINCT c) AS claim_count,
      size(devices) AS device_count,
      size(accounts) AS account_count,
      size(agents) AS agent_count,
      size(garages) AS garage_count
  `;

  let result: { result_set: unknown[][] };
  try {
    result = await g.query(query, { tenant_id: tenantId });
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_query_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (!result.result_set || result.result_set.length === 0) {
    return {
      sharedDeviceCount: 0,
      sharedAccountCount: 0,
      agentClaimDensity: 0,
      garageDensity: 0,
      ringScore: 0,
      entityRefs: [],
    };
  }

  return _computeFraudRingSignals(result.result_set[0], []);
}

/**
 * Graph loader consuming kg_entity_staging (from W17-A).
 * If absent, accepts the same row shape from a local fixture.
 * 2026-12-03 W31: parameterized queries in upsertClaimGraph protect
 * all loaded data from injection.
 */
export async function loadGraphFromStaging(
  tenantId: string,
  rows?: Array<Record<string, unknown>>
): Promise<{ loaded: number; errors: number }> {
  // If no rows provided, use fixture for sandbox/demo
  const data =
    rows ??
    ([
      {
        claim_ref: "CLM-FIX-001",
        claim_number: "C-2026-0001",
        amount: 500000,
        claim_type: "motor",
        status: "open",
        policy_ref: "POL-FIX-001",
        policy_number: "P-2026-0001",
        premium: 50000,
        product_id: "MOT-COMP",
        member_ref: "M-FIX-001",
        member_name: "Test Member",
        agent_ref: "A-FIX-001",
        agent_code: "AG001",
        agent_name: "Test Agent",
      },
    ] as Array<Record<string, unknown>>);

  let loaded = 0;
  let errors = 0;
  for (const row of data) {
    try {
      await upsertClaimGraph({
        tenantId,
        claimRef: String(row.claim_ref ?? row.claimRef ?? ""),
        claimNumber: String(row.claim_number ?? row.claimNumber ?? ""),
        amount: Number(row.amount ?? 0),
        claimType: String(row.claim_type ?? row.claimType ?? ""),
        status: String(row.status ?? ""),
        policyRef: String(row.policy_ref ?? row.policyRef ?? ""),
        policyNumber: String(row.policy_number ?? row.policyNumber ?? ""),
        premium: Number(row.premium ?? 0),
        productId: String(row.product_id ?? row.productId ?? ""),
        memberRef: String(row.member_ref ?? row.memberRef ?? ""),
        memberName: String(row.member_name ?? row.memberName ?? ""),
        memberEmail: row.member_email ? String(row.member_email) : undefined,
        memberPhone: row.member_phone ? String(row.member_phone) : undefined,
        deviceImei: row.device_imei ? String(row.device_imei) : undefined,
        bankAccountRef: row.bank_account_ref ? String(row.bank_account_ref) : undefined,
        bankAccountNumber: row.bank_account_number ? String(row.bank_account_number) : undefined,
        bankCode: row.bank_code ? String(row.bank_code) : undefined,
        agentRef: row.agent_ref ? String(row.agent_ref) : undefined,
        agentCode: row.agent_code ? String(row.agent_code) : undefined,
        agentName: row.agent_name ? String(row.agent_name) : undefined,
        agentTier: row.agent_tier ? String(row.agent_tier) : undefined,
        garageRef: row.garage_ref ? String(row.garage_ref) : undefined,
        garageName: row.garage_name ? String(row.garage_name) : undefined,
        garageLocation: row.garage_location ? String(row.garage_location) : undefined,
      });
      loaded++;
    } catch {
      errors++;
    }
  }
  return { loaded, errors };
}

export interface NeighborNode {
  id: string;
  labels: string[];
  properties: Record<string, unknown>;
  relationship: string;
  direction: "out" | "in";
}

export interface GraphPath {
  nodes: Array<{ id: string; labels: string[] }>;
  edges: Array<{ source: string; target: string; type: string }>;
  length: number;
}

/**
 * Get neighbors of a node up to a given depth.
 * 2026-12-06 W31-rev1: fully parameterized Cypher.
 */
export async function getNodeNeighbors(
  nodeId: string,
  depth: number
): Promise<NeighborNode[]> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);

  validateRef(nodeId);
  if (depth < 1) depth = 1;
  if (depth > 5) depth = 5; // cap depth to prevent excessive queries

  const query = `
    MATCH (n {ref: $node_id})-[r*1..$depth]-(m)
    WHERE n <> m
    RETURN DISTINCT m.ref AS id, labels(m) AS labels, properties(m) AS props,
                    type(r[0]) AS rel_type, startNode(r[0]).ref = $node_id AS is_out
    LIMIT 100
  `;

  let result: { result_set: unknown[][] };
  try {
    result = await g.query(query, { node_id: nodeId, depth });
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_query_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const neighbors: NeighborNode[] = [];
  if (!result.result_set) return neighbors;

  for (const row of result.result_set) {
    const id = String(row[0] ?? "");
    const labels = Array.isArray(row[1]) ? (row[1] as string[]) : [];
    const props = (row[2] as Record<string, unknown>) ?? {};
    const relType = String(row[3] ?? "");
    const isOut = Boolean(row[4]);
    if (id) {
      neighbors.push({
        id,
        labels,
        properties: props,
        relationship: relType,
        direction: isOut ? "out" : "in",
      });
    }
  }
  return neighbors;
}

/**
 * Find shortest path between two nodes.
 * 2026-12-06 W31-rev1: fully parameterized Cypher.
 */
export async function findShortestPath(
  fromId: string,
  toId: string,
  maxHops: number = 10
): Promise<GraphPath> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);

  validateRef(fromId);
  validateRef(toId);
  if (maxHops < 1) maxHops = 1;
  if (maxHops > 10) maxHops = 10;

  const query = `
    MATCH path = shortestPath((a {ref: $from_id})-[*1..$max_hops]-(b {ref: $to_id}))
    RETURN [n IN nodes(path) | {id: n.ref, labels: labels(n)}] AS node_list,
           [r IN relationships(path) | {source: startNode(r).ref, target: endNode(r).ref, type: type(r)}] AS edge_list,
           length(path) AS path_length
  `;

  let result: { result_set: unknown[][] };
  try {
    result = await g.query(query, { from_id: fromId, to_id: toId, max_hops: maxHops });
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_query_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (!result.result_set || result.result_set.length === 0) {
    return { nodes: [], edges: [], length: 0 };
  }

  const row = result.result_set[0];
  const nodeList = (row[0] as Array<{ id: string; labels: string[] }>) ?? [];
  const edgeList = (row[1] as Array<{ source: string; target: string; type: string }>) ?? [];
  const pathLength = (row[2] as number) ?? 0;

  return {
    nodes: nodeList,
    edges: edgeList,
    length: pathLength,
  };
}

/** Status probe for health checks. */
export function fraudGraphStatus():
  | { available: false; reason: string }
  | { available: true; graphName: string; urlHost: string } {
  if (!falkordbAvailable) {
    return { available: false, reason: "falkordb npm package not installed" };
  }
  const { url, graphName } = config();
  let urlHost = url;
  try {
    urlHost = new URL(url.replace("redis://", "http://")).host;
  } catch {
    // ignore
  }
  return { available: true, graphName, urlHost };
}
