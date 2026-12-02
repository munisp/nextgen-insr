/**
 * fraudGraph.ts — FalkorDB TypeScript client for insurance fraud graph.
 * 2026-12-02 W17-B
 *
 * Provides: upsertClaimGraph (claim, policy, member, device/imei, bank account
 * ref, agent, garage nodes + relationships), getFraudRingSignals (shared-device
 * count, shared-account count, agent-claim density, garage density).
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
  query(q: string): Promise<{ result_set: unknown[][] }>;
}

interface FalkorDBClient {
  select_graph(name: string): FalkorGraph;
}

interface FalkorDBCtor {
  new (url: string): FalkorDBClient;
  from_url?(url: string): FalkorDBClient;
}

// 2026-12-02 W17-B: falkordb is an OPTIONAL runtime dependency — it is deliberately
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
 */
export async function upsertClaimGraph(input: ClaimGraphInput): Promise<void> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);
  const t = input.tenantId;

  const q = `
    MERGE (c:Claim {ref: "${input.claimRef}", tenant_id: "${t}"})
    SET c.claim_number = "${input.claimNumber}",
        c.amount = ${input.amount},
        c.claim_type = "${input.claimType}",
        c.status = "${input.status}"
        ${input.incidentDate ? `, c.incident_date = "${input.incidentDate}"` : ""}

    MERGE (p:Policy {ref: "${input.policyRef}", tenant_id: "${t}"})
    SET p.policy_number = "${input.policyNumber}",
        p.premium = ${input.premium},
        p.product_id = "${input.productId}"
    MERGE (c)-[:CLAIM_ON_POLICY]->(p)

    MERGE (m:Member {ref: "${input.memberRef}", tenant_id: "${t}"})
    SET m.name = "${input.memberName}"
        ${input.memberEmail ? `, m.email = "${input.memberEmail}"` : ""}
        ${input.memberPhone ? `, m.phone = "${input.memberPhone}"` : ""}
    MERGE (c)-[:FILED_BY]->(m)

    ${input.deviceImei ? `
    MERGE (d:Device {ref: "${input.deviceImei}", tenant_id: "${t}"})
    SET d.imei = "${input.deviceImei}"
        ${input.deviceType ? `, d.device_type = "${input.deviceType}"` : ""}
    MERGE (m)-[:OWNS_DEVICE]->(d)
    ` : ""}

    ${input.bankAccountRef ? `
    MERGE (b:BankAccount {ref: "${input.bankAccountRef}", tenant_id: "${t}"})
    SET b.account_number = "${input.bankAccountNumber ?? ""}",
        b.bank_code = "${input.bankCode ?? ""}"
    MERGE (m)-[:LINKED_ACCOUNT]->(b)
    ` : ""}

    ${input.agentRef ? `
    MERGE (a:Agent {ref: "${input.agentRef}", tenant_id: "${t}"})
    SET a.agent_code = "${input.agentCode ?? ""}",
        a.name = "${input.agentName ?? ""}"
        ${input.agentTier ? `, a.tier = "${input.agentTier}"` : ""}
    MERGE (c)-[:HANDLED_BY]->(a)
    ` : ""}

    ${input.garageRef ? `
    MERGE (gr:Garage {ref: "${input.garageRef}", tenant_id: "${t}"})
    SET gr.garage_name = "${input.garageName ?? ""}"
        ${input.garageLocation ? `, gr.location = "${input.garageLocation}"` : ""}
    MERGE (c)-[:REPAIRED_AT]->(gr)
    ` : ""}
  `;

  try {
    await g.query(q);
  } catch (err) {
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `falkordb_query_failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * Compute fraud ring signals for a set of entity references.
 * Returns ring metrics: shared-device count, shared-account count,
 * agent-claim density, garage density.
 */
export async function getFraudRingSignals(
  tenantId: string,
  entityRefs: string[]
): Promise<FraudRingSignals> {
  const { db, graphName } = ensureClient();
  const g = db.select_graph(graphName);

  const refs = entityRefs.map((r) => `"${r}"`).join(", ");

  const q = `
    MATCH (c:Claim)
    WHERE c.ref IN [${refs}] AND c.tenant_id = "${tenantId}"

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
    result = await g.query(q);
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

  const row = result.result_set[0];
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
 * Graph loader consuming kg_entity_staging (from W17-A).
 * If absent, accepts the same row shape from a local fixture.
 * 2026-12-02 W17-B: lead reconciles W17-A integration.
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
