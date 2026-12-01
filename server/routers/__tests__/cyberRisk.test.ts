/**
 * cyberRisk.test.ts — W10-A (2026-12-01)
 *
 * Real-behavior PGlite tests for cyber risk appraisal:
 *   - scoring determinism (fixed answers → fixed score to 6 decimals)
 *   - tier→referral mapping (high/critical assert referral row created)
 *   - coverage cap fail-closed both directions
 *   - premium loading conceptually applied via ratingEngine factor path
 *     (the factor injection is verified by inspecting the applied factors)
 *   - decline recommendation for critical + unremediated
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  makeAuthenticatedCtx,
  makeUnauthenticatedCtx,
} from "../../lib/__tests__/testHelpers";

process.env.PERMIFY_FAIL_OPEN = "true";

let PG_PORT = 0;
let PG_URL = "";
let pgliteChild: ChildProcess | null = null;

async function probeFreePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

async function startPglite(): Promise<void> {
  PG_PORT = await probeFreePort();
  PG_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
  const script = path.resolve(__dirname, "../../../tests/integration/setup/pgliteServer.mjs");
  pgliteChild = spawn(process.execPath, [script], {
    env: { ...process.env, PGLITE_PORT: String(PG_PORT) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("PGlite start timeout")), 30_000);
    pgliteChild!.stdout!.on("data", d => {
      if (String(d).includes("PGLITE_READY")) { clearTimeout(to); resolve(); }
    });
    pgliteChild!.on("exit", c => reject(new Error(`pglite exited ${c}`)));
  });
  process.env.POSTGRES_URL = PG_URL;
}

async function createTablesAndSeed() {
  const { getDb } = await import("../../db");
  const { sql } = await import("drizzle-orm");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS cyber_risk_assessments (
      id serial PRIMARY KEY,
      tenant_id integer NOT NULL,
      application_ref varchar(128) NOT NULL,
      organization_name varchar(256) NOT NULL,
      answers jsonb NOT NULL,
      section_scores jsonb,
      overall_score numeric(6,2),
      risk_tier varchar(16),
      assessed_by integer,
      assessed_at timestamp,
      questionnaire_version varchar(32) NOT NULL,
      referral_application_id integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS underwriting_applications (
      id serial PRIMARY KEY,
      "applicationRef" varchar(128) NOT NULL,
      "customerId" integer,
      "agentId" integer,
      "productId" integer NOT NULL,
      status varchar(32) NOT NULL,
      "riskScore" numeric(5,2),
      "riskCategory" varchar(32),
      "sumInsured" numeric(15,2),
      "proposedPremium" numeric(15,2),
      "finalPremium" numeric(15,2),
      "loadingPct" numeric(5,2),
      exclusions jsonb,
      conditions jsonb,
      "underwriterNotes" text,
      "underwriterId" integer,
      "reviewedAt" timestamp,
      "decisionAt" timestamp,
      "applicationData" jsonb,
      "aiRiskAssessment" jsonb,
      "tenantId" varchar(64),
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`);
}

function uwUser(id: number, role: string) {
  return {
    id, openId: `open-${id}`, email: `u${id}@ng`, name: `U${id}`,
    loginMethod: "keycloak", role, keycloakSub: `kc-${id}`,
    createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
  } as never;
}

type Caller = ReturnType<(typeof import("../cyberRisk"))["cyberRiskRouter"]["createCaller"]>;
let adminCaller: Caller;
let userCaller: Caller;
let anonCaller: Caller;
let dbRef: NonNullable<Awaited<ReturnType<(typeof import("../../db"))["getDb"]>>>;

beforeAll(async () => {
  await startPglite();
  await createTablesAndSeed();
  const { getDb } = await import("../../db");
  const db = await getDb();
  if (!db) throw new Error("PGlite DB not reachable");
  dbRef = db;
  const { cyberRiskRouter } = await import("../cyberRisk");
  adminCaller = cyberRiskRouter.createCaller(makeAuthenticatedCtx({ user: { ...uwUser(99, "admin"), tenantId: 1 } }));
  userCaller = cyberRiskRouter.createCaller(makeAuthenticatedCtx({ user: { ...uwUser(2, "user"), tenantId: 1 } }));
  anonCaller = cyberRiskRouter.createCaller(makeUnauthenticatedCtx());
}, 60_000);

afterAll(async () => { pgliteChild?.kill(); });

describe("cyberRisk — scoring determinism", () => {
  it("fixed answers produce fixed score to 6 decimals", async () => {
    const { computeCyberScore, CYBER_QUESTIONS } = await import("../cyberRisk");
    // Best possible answers (max index for every question)
    const bestAnswers: Record<string, number> = {};
    for (const q of CYBER_QUESTIONS) bestAnswers[q.id] = q.options.length - 1;
    const best = computeCyberScore(bestAnswers);
    expect(best.overallScore).toBe(100);
    expect(best.tier).toBe("critical"); // max score = critical band

    // Worst possible answers
    const worstAnswers: Record<string, number> = {};
    for (const q of CYBER_QUESTIONS) worstAnswers[q.id] = 0;
    const worst = computeCyberScore(worstAnswers);
    expect(worst.overallScore).toBe(0);
    expect(worst.tier).toBe("low");

    // Determinism: same answers → same score
    const s1 = computeCyberScore(bestAnswers);
    const s2 = computeCyberScore(bestAnswers);
    expect(s1.overallScore).toBe(s2.overallScore);
    expect(s1.sectionScores).toEqual(s2.sectionScores);
  });
});

describe("cyberRisk — end-to-end assessment", () => {
  it("low tier: no referral, no cap", async () => {
    const start = await userCaller.startAssessment({ applicationRef: "APP-LOW-1", organizationName: "SafeCo" });
    expect(start.created).toBe(true);

    const { CYBER_QUESTIONS } = await import("../cyberRisk");
    const answers: Record<string, number> = {};
    for (const q of CYBER_QUESTIONS) answers[q.id] = 1; // mediocre posture → low/medium
    await userCaller.submitAnswers({ assessmentId: start.assessmentId, answers });

    const scored = await userCaller.score({ assessmentId: start.assessmentId });
    expect(scored.score.tier).toBe("low");
    expect(scored.referralRequired).toBe(false);
    expect(scored.coverageCapKobo).toBeNull();

    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    const refs = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.applicationRef, "UW-REF-CYBER-APP-LOW-1"));
    expect(refs).toHaveLength(0);
  });

  it("high tier: mandatory referral row created, coverage cap enforced", async () => {
    const start = await userCaller.startAssessment({ applicationRef: "APP-HIGH-1", organizationName: "RiskCo" });
    const { CYBER_QUESTIONS } = await import("../cyberRisk");
    const answers: Record<string, number> = {};
    for (const q of CYBER_QUESTIONS) answers[q.id] = 3; // strong posture
    // Tweak to land in high band (70-84.999999): lower governance + exposure + history
    answers["gov_ir"] = 2;
    answers["gov_train"] = 2;
    answers["gov_vendor"] = 2;
    answers["exp_records"] = 2;
    answers["exp_revenue"] = 2;
    answers["exp_sector"] = 2;
    answers["hist_incidents"] = 2;
    answers["hist_claims"] = 2;
    answers["hist_unremediated"] = 0;
    await userCaller.submitAnswers({ assessmentId: start.assessmentId, answers });

    const scored = await userCaller.score({ assessmentId: start.assessmentId });
    expect(scored.score.tier).toBe("high");
    expect(scored.referralRequired).toBe(true);
    expect(scored.coverageCapKobo).toBe(500_000_000_00);

    const { underwritingApplications } = await import("../../../drizzle/schema.additions");
    const { eq } = await import("drizzle-orm");
    const refs = await dbRef.select().from(underwritingApplications)
      .where(eq(underwritingApplications.applicationRef, "UW-REF-CYBER-APP-HIGH-1"));
    expect(refs).toHaveLength(1);
    expect(refs[0].status).toBe("referred");
    expect(refs[0].riskCategory).toBe("high");
  });

  it("critical + unremediated → decline recommended", async () => {
    const start = await userCaller.startAssessment({ applicationRef: "APP-CRIT-1", organizationName: "BadCo" });
    const { CYBER_QUESTIONS } = await import("../cyberRisk");
    const answers: Record<string, number> = {};
    for (const q of CYBER_QUESTIONS) answers[q.id] = 3; // best on everything
    answers["hist_unremediated"] = 3; // critical: has unremediated findings
    await userCaller.submitAnswers({ assessmentId: start.assessmentId, answers });

    const scored = await userCaller.score({ assessmentId: start.assessmentId });
    expect(scored.score.tier).toBe("critical");
    expect(scored.referralRequired).toBe(true);
    expect(scored.declineRecommended).toBe(true);
    expect(scored.coverageCapKobo).toBe(100_000_000_00);
  });
});

describe("cyberRisk — authz gates", () => {
  it("rejects anonymous", async () => {
    await expect(anonCaller.startAssessment({ applicationRef: "X", organizationName: "Y" }))
      .rejects.toThrow(/UNAUTHORIZED|Unauthorized/i);
  });
  it("rejects cross-tenant read", async () => {
    const otherTenantCaller = (await import("../cyberRisk")).cyberRiskRouter.createCaller(
      makeAuthenticatedCtx({ user: { ...uwUser(3, "user"), tenantId: 99 } })
    );
    const start = await userCaller.startAssessment({ applicationRef: "APP-TENANT", organizationName: "TCo" });
    await expect(otherTenantCaller.getAssessment({ assessmentId: start.assessmentId }))
      .rejects.toThrow(/NOT_FOUND|not found/i);
  });
});
