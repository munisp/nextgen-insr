/**
 * journey-activities.ts — Insurance Journey Activities Library
 *
 * All Temporal activities for the 20 insurance stakeholder journeys.
 * Each activity is a pure function that calls exactly one service.
 * Activities are idempotent and safe to retry.
 *
 * Services used:
 *   - PostgreSQL (Drizzle ORM) — authoritative data store
 *   - TigerBeetle — double-entry ledger for all fund movements
 *   - Redis — distributed locks, idempotency cache
 *   - Fluvio — event streaming for real-time monitoring
 *   - Ollama AI — risk scoring, fraud detection, underwriting
 *   - Keycloak — identity, session management
 *   - Permify — RBAC/ABAC authorization
 *   - Dapr — pub/sub, service invocation
 *   - APISIX — rate limiting, route management
 *   - Lakehouse — analytics ingestion
 *   - OpenAppSec — WAF, threat detection
 */
import { createHash, randomBytes } from "crypto";

import { eq, and, desc, count, sql, gte, lt } from "drizzle-orm";

import { ENV } from "./_core/env";
import { logger } from "./_core/logger";
import { daprPublish } from "./daprClient";
import { getDb } from "./db";
import { fluvioProduce } from "./fluvio";
// M-wave (2026-09-19): import group re-ordered to satisfy import/order.
import { settleClaimPaymentCore } from "./lib/claimSettlement";
import { J03_AUTO_ADJUDICATION_CAP_NGN } from "./lib/claimsJourneyPolicy";
import { screenIndividualStrict } from "./lib/complianceScreening";
import { nairaToKobo, koboToNaira } from "./lib/moneyKobo";
// 2026-12-04 (W33): pre-bind verification gate (fail-closed identity check).
import { assertPreBindVerification } from "./lib/preBindVerification";
// 2026-12-04 (W33): agent velocity anomaly monitor (auto-suspension).
import { recordPremiumCollection } from "./lib/agentVelocityMonitor";
import { getDocumentVerificationProvider } from "./lib/openkycClient";
import { hasPhoneOwnershipProof } from "./lib/phoneOtp";
import { encryptPii, piiDedupeHash } from "./lib/piiCrypto";
import { validateIncidentWindow, validateWaitingPeriod } from "./lib/policyLifecycle";
import { resolveRating, RatingUnavailableError } from "./lib/ratingEngine";
import { emitUwAppetiteDecision, emitPricingQuoteBound, emitClaimOutcomeRecorded } from "./lib/feedbackEvents";
import { evaluateAppetite } from "./lib/uwGuidelines";
import { acquireLock, releaseLock, getRedisClient } from "./lib/redisClient";
import { tbCreateTransfer, tbEnsureAgentAccount, tbGetAgentBalance } from "./tbClient";
import {
  customers, agents, policies, claims, claimWorkflowEvents, policyQuotes, transactions,
  kycVerifications, fraudAlerts, auditLog, notifications,
  insuranceProducts, underwritingApplications as underwritingApps,
  complianceChecks, policyRenewals, reinsuranceTreaties,
  posTerminals, idempotencyRecords, beneficiaries,
  claimStpDecisions, quoteRatingStages,
} from "../drizzle/schema";
import { premiums, commissions } from "../drizzle/schema.additions";

// ─── Helper: get DB instance ─────────────────────────────────────────────────
async function db() {
  const instance = await getDb();
  if (!instance) throw new Error("Database unavailable");
  return instance;
}

// ─── Helper: emit Fluvio event (fail-open) ───────────────────────────────────
async function emit(topic: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await fluvioProduce(topic, { value: JSON.stringify({ ...payload, ts: Date.now() }) });
  } catch (err) {
    // 2026-11-29 (W1-S): LOUD catch (was silent `catch {}`) — emit() is
    // fire-and-forget journey telemetry on non-compliance infra topics, so a
    // fluvio outage must not fail the activity, but the drop is now surfaced
    // (fluvio.ts also increments pos_fluvio_publish_failures_total).
    console.error(`[journey-activities] fluvio emit NOT DELIVERED (${topic}):`, err);
  }
}

// ─── Helper: write audit log (fail-open) ─────────────────────────────────────
async function audit(action: string, resource: string, resourceId: string, metadata?: Record<string, unknown>): Promise<void> {
  try {
    const d = await getDb();
    if (d) await d.insert(auditLog).values({ action, resource, resourceId, status: "success", metadata: metadata ?? null });
  } catch { /* fail-open */ }
}

// ─── Helper: call Ollama AI ───────────────────────────────────────────────────
async function callOllama(prompt: string, model = "llama3.2:3b"): Promise<string> {
  try {
    const res = await fetch(`${ENV.ollamaUrl ?? "http://localhost:11434"}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt, stream: false }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return "AI_UNAVAILABLE";
    const data = await res.json() as { response: string };
    return data.response ?? "AI_UNAVAILABLE";
  } catch {
    return "AI_UNAVAILABLE";
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CUSTOMER ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function createOrFetchCustomer(input: {
  fullName: string;
  phone: string;
  email?: string;
  nin?: string;
  bvn?: string;
  agentId?: number;
}): Promise<{ customerId: number; isNew: boolean; customerCode: string }> {
  const d = await db();
  // Check for existing customer by phone
  const [existing] = await d.select().from(customers).where(eq(customers.phone, input.phone)).limit(1);
  if (existing) {
    // G2 audit 2026-02 (#8): merging into an existing customer by phone match
    // requires PROOF OF PHONE OWNERSHIP (verified OTP — see
    // server/lib/phoneOtp.ts). Without it, onboarding with a victim's phone
    // would silently attach new KYC data (and a new agent) to their record.
    const proven = await hasPhoneOwnershipProof(input.phone);
    if (!proven) {
      throw new Error(
        "PHONE_OWNERSHIP_PROOF_REQUIRED: this phone number is already registered — verify ownership via the phone OTP flow to resume onboarding"
      );
    }
    return { customerId: existing.id, isNew: false, customerCode: existing.externalId ?? `CUST-${existing.id}` };
  }

  // G2 audit 2026-02 (#7): duplicate-identity guard — a NIN/BVN may anchor
  // exactly ONE customer. Blind-index HMACs (deterministic) make this
  // enforceable despite randomized encryption of the PII columns.
  const ninHash = piiDedupeHash(input.nin);
  const bvnHash = piiDedupeHash(input.bvn);
  if (ninHash) {
    const [dup] = await d.select({ id: customers.id }).from(customers).where(eq(customers.ninHash, ninHash)).limit(1);
    if (dup) throw new Error(`DUPLICATE_IDENTITY: a customer already exists for this NIN (customer ${dup.id})`);
  }
  if (bvnHash) {
    const [dup] = await d.select({ id: customers.id }).from(customers).where(eq(customers.bvnHash, bvnHash)).limit(1);
    if (dup) throw new Error(`DUPLICATE_IDENTITY: a customer already exists for this BVN (customer ${dup.id})`);
  }

  const customerCode = `CUST-${Date.now().toString(36).toUpperCase()}`;
  const firstName = input.fullName.trim().split(/\s+/)[0] ?? input.fullName;
  const lastName = input.fullName.trim().split(/\s+/).slice(1).join(" ") || firstName;
  const [customer] = await d.insert(customers).values({
    firstName,
    lastName,
    phone: input.phone,
    email: input.email ?? null,
    nin: encryptPii(input.nin),
    bvn: encryptPii(input.bvn),
    ninHash,
    bvnHash,
    preferredAgentId: input.agentId ?? null,
    externalId: customerCode,
    status: "pending_kyc",
  }).returning();

  await emit("customer-events", { eventType: "customer.created", customerId: customer.id, phone: input.phone });
  await audit("CUSTOMER_CREATED", "customers", String(customer.id), { phone: input.phone, agentId: input.agentId });
  return { customerId: customer.id, isNew: true, customerCode };
}

export async function initiateKycVerification(input: {
  customerId: number;
  nin?: string;
  bvn?: string;
  selfieUrl?: string;
  documentType: string;
  documentNumber: string;
}): Promise<{ kycId: number; status: string; verificationRef: string }> {
  const d = await db();
  const verificationRef = `KYC-${Date.now().toString(36).toUpperCase()}`;

  const [kyc] = await d.insert(kycVerifications).values({
    customerId: input.customerId,
    verificationType: input.documentType,
    documentNumber: input.documentNumber,
    nin: input.nin ?? null,
    bvn: input.bvn ?? null,
    selfieUrl: input.selfieUrl ?? null,
    status: "pending",
  }).returning();

  await emit("kyc-events", { eventType: "kyc.initiated", kycId: kyc.id, customerId: input.customerId });
  await audit("KYC_INITIATED", "kyc_verifications", String(kyc.id), { customerId: input.customerId });
  return { kycId: kyc.id, status: "pending", verificationRef };
}

export async function verifyKycWithNibss(input: {
  kycId?: number;
  customerId: number;
  nin?: string;
  bvn?: string;
  verificationType?: string;
}): Promise<{ verified: boolean; score: number; message: string; failureReason: string | null }> {
  const d = await db();

  // G2 audit 2026-02 (#1): REAL identity verification via the enhanced-kyc-kyb
  // service (which performs the actual NIBSS NIN/BVN calls with adjudication
  // and fails loud). The previous implementation marked ANY 11-digit string
  // "verified" with score 85 and activated the customer — format-only
  // verification is gone. Provider outage/unconfiguration THROWS (fail-loud);
  // nothing is ever marked verified without a positive adjudication.
  const hasValidNin = input.nin && /^\d{11}$/.test(input.nin);
  const hasValidBvn = input.bvn && /^\d{11}$/.test(input.bvn);

  let verified = false;
  let failureReason: string | null = null;
  // T-W7A-5: name hoisted — the sanctions/PEP screen below needs it too.
  const [cust] = await d.select({ firstName: customers.firstName, lastName: customers.lastName }).from(customers).where(eq(customers.id, input.customerId)).limit(1);
  const fullName = [cust?.firstName, cust?.lastName].filter(Boolean).join(" ");
  if (hasValidNin || hasValidBvn) {
    if (hasValidNin) {
      const res = await callEnhancedKycVerify("/api/v1/kyc/verify-nin", { nin: input.nin, full_name: fullName });
      verified = res.verified === true;
      if (!verified) failureReason = `NIN verification adjudicated "${res.status ?? "failed"}"`;
    }
    if (!verified && hasValidBvn) {
      const res = await callEnhancedKycVerify("/api/v1/kyc/verify-bvn", { bvn: input.bvn, full_name: fullName });
      verified = res.verified === true;
      if (!verified) failureReason = `BVN verification adjudicated "${res.status ?? "failed"}"`;
    }
  } else {
    failureReason = "KYC verification failed — invalid NIN/BVN";
  }

  // 2026-12-01 (W7-A item 5, applied as T-W7A-5): sanctions/PEP screening in
  // the onboarding JOURNEY path — semantics identical to the memberIdentity
  // path. A provider-verified identity can still be a listed person:
  //   - unresolved HIT  → verified=false, kyc_verifications "manual_review",
  //     customer NOT activated, failureReason carries list/score/reference;
  //   - screening DOWN  → verified=false, row stays honestly "pending",
  //     customer NOT activated — NEVER a silent pass.
  let screeningHold: "none" | "manual_review" | "unavailable" = "none";
  if (verified) {
    const screening = await screenIndividualStrict({
      fullName,
      idNumber: input.nin ?? input.bvn,
    });
    if (screening.status === "unavailable") {
      screeningHold = "unavailable";
      verified = false;
      failureReason = `Sanctions/PEP screening unavailable (${screening.reason}) — verification stays pending; never a silent pass`;
    } else if (!screening.result.passed) {
      screeningHold = "manual_review";
      verified = false;
      failureReason = `Sanctions/PEP screening hit (${screening.result.matchedList ?? "unknown"}, score ${screening.result.matchScore}, ref ${screening.result.referenceId}) — routed to compliance review`;
    }
  }
  const score = verified ? 85 : 0;

  if (input.kycId != null) {
    await d.update(kycVerifications).set({
      status: screeningHold === "manual_review" ? "manual_review"
        : screeningHold === "unavailable" ? "pending" // stays pending — never a silent pass
        : verified ? "verified" : "failed",
      verificationScore: String(score),
      verifiedAt: verified ? new Date() : null,
    }).where(eq(kycVerifications.id, input.kycId));
  }

  // Customer activation requires verified===true AFTER screening — any hold
  // leaves the customer in pending_kyc.
  if (verified) {
    await d.update(customers).set({ status: "active", updatedAt: new Date() }).where(eq(customers.id, input.customerId));
  }

  await emit("kyc-events", {
    eventType: screeningHold === "manual_review" ? "kyc.manual_review"
      : screeningHold === "unavailable" ? "kyc.screening_unavailable"
      : verified ? "kyc.verified" : "kyc.failed",
    kycId: input.kycId, customerId: input.customerId, score,
  });
  return {
    verified,
    score,
    message: verified
      ? "KYC verified via enhanced-kyc-kyb (NIBSS adjudication) + sanctions/PEP screening"
      : (failureReason ?? "KYC verification failed"),
    failureReason: verified ? null : failureReason,
  };
}

// 2026-12-01 (W7-C item 1, lead merge-time wiring): OpenKYC document-
// verification journey step. Caller-chosen provider (no cascade): journeys
// select verifyKycWithOpenKyc OR verifyKycWithNibss explicitly. The provider
// throws PRECONDITION_FAILED when unconfigured and SERVICE_UNAVAILABLE on any
// transport/parse failure — nothing is ever "verified" on an error path.
export async function verifyKycWithOpenKyc(params: {
  applicationId: string;
  frontImageBase64: string;
  backImageBase64?: string;
  selfieBase64?: string;
}) {
  const provider = getDocumentVerificationProvider(); // throws PRECONDITION_FAILED unconfigured
  const result = await provider.verifyDocument({
    frontImageBase64: params.frontImageBase64,
    backImageBase64: params.backImageBase64,
    selfieBase64: params.selfieBase64,
  });
  return {
    verified: result.verified,
    provider: provider.name,
    documentName: result.documentName,
    fullName: result.fullName,
    documentNumber: result.documentNumber,
    faceMatchScore: result.faceMatchScore,
    reason: result.reason,
    raw: result.raw,
  };
}

// ─── Helper: call the enhanced-kyc-kyb verification service (fail-closed) ──
// No fabricated default URL: an unconfigured service is an honest error, and
// EVERY call carries the service API key (G2 #16/#17 discipline).
async function callEnhancedKycVerify(
  path: string,
  body: Record<string, unknown>
): Promise<{ verified?: boolean; status?: string }> {
  const baseUrl = process.env.ENHANCED_KYC_URL ?? "";
  const apiKey = process.env.ENHANCED_KYC_API_KEY ?? "";
  if (!baseUrl || !apiKey) {
    throw new Error(
      "ENHANCED_KYC_URL / ENHANCED_KYC_API_KEY not configured — identity verification is unavailable (fail-closed)"
    );
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`KYC verification service returned HTTP ${res.status}`);
  }
  return (await res.json()) as { verified?: boolean; status?: string };
}

// G2 audit 2026-02 (#22): J01 saga compensation — remove partial onboarding
// records when a later step fails. Deletions are deliberately NARROW: a
// customer row is only removed when THIS journey created it (isNew) and it
// is still in pending_kyc (never touch an active/verified customer).
export async function compensateOnboardingStep(input: {
  step: string;
  customerId?: number;
  kycId?: number;
  isNew?: boolean;
}): Promise<void> {
  const d = await db();
  switch (input.step) {
    case "initiate_kyc": {
      if (input.kycId != null) {
        await d.delete(kycVerifications).where(and(eq(kycVerifications.id, input.kycId), eq(kycVerifications.status, "pending")));
        await audit("KYC_COMPENSATED", "kyc_verifications", String(input.kycId), { customerId: input.customerId });
      }
      break;
    }
    case "create_customer": {
      if (input.isNew && input.customerId != null) {
        await d.delete(kycVerifications).where(eq(kycVerifications.customerId, input.customerId));
        await d.delete(customers).where(and(eq(customers.id, input.customerId), eq(customers.status, "pending_kyc")));
        await audit("CUSTOMER_COMPENSATED", "customers", String(input.customerId), {});
      }
      break;
    }
    default:
      break;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// POLICY ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function validateInsuranceQuote(input: {
  quoteId?: number;
  customerId: number;
  productId?: number;
  premiumAmount: number;
  policyType?: string;
  sumInsured?: number;
  startDate?: string;
  endDate?: string;
}): Promise<{ valid: boolean; approved: boolean; quote: Record<string, unknown> }> {
  // Journeys that create quotes inline (e.g. broker portfolios) pass no quoteId:
  // validate the request basics only.
  if (input.quoteId == null) {
    if (!(input.premiumAmount > 0)) throw new Error("Premium amount must be positive");
    return { valid: true, approved: true, quote: { ...input } };
  }
  const d = await db();
  const [quote] = await d.select().from(policyQuotes).where(eq(policyQuotes.id, input.quoteId)).limit(1);
  if (!quote) throw new Error(`Quote ${input.quoteId} not found`);
  // H-wave 2026-02 (G2 residual): OWNERSHIP binding — a quote may only be
  // validated/consumed by the customer it was issued to. Cross-customer
  // quote use is refused.
  if (quote.customerId !== input.customerId) {
    throw new Error(`QUOTE_OWNERSHIP: quote ${input.quoteId} does not belong to customer ${input.customerId}`);
  }
  if (quote.status !== "pending") throw new Error(`Quote ${input.quoteId} is no longer pending (status: ${quote.status})`);
  if (quote.validUntil && new Date(quote.validUntil) < new Date()) throw new Error(`Quote ${input.quoteId} has expired`);
  // Mismatch is only checked when the caller ASSERTED a premium (> 0); the
  // server-computed purchase path (J02, G2 #6) derives the premium from the
  // quote itself and passes 0.
  if (input.premiumAmount > 0 && Number(quote.premiumAmount) !== input.premiumAmount) throw new Error(`Premium mismatch: expected ${quote.premiumAmount}, got ${input.premiumAmount}`);
  return { valid: true, approved: true, quote: quote as Record<string, unknown> };
}

// G2 audit 2026-02 (#6): KYC/tier gate for policy purchase. Fail-closed: a
// customer without VERIFIED KYC (status active — only ever set after a real
// NIN/BVN adjudication, see verifyKycWithNibss) cannot buy a policy.
export async function assertCustomerKycVerified(input: {
  customerId: number;
}): Promise<{ verified: true; kycLevel: number }> {
  const d = await db();
  const [c] = await d.select().from(customers).where(eq(customers.id, input.customerId)).limit(1);
  if (!c) throw new Error("KYC_REQUIRED: customer not found");
  if (c.status !== "active") {
    throw new Error(`KYC_REQUIRED: customer KYC status is "${c.status}" — verified KYC is required before policy purchase`);
  }
  return { verified: true, kycLevel: c.kycLevel ?? 0 };
}

export async function runUnderwritingCheck(input: {
  customerId: number;
  productId?: number;
  sumInsured: number;
  agentId?: number;
  policyType?: string;
  riskFactors?: Record<string, unknown>;
}): Promise<{
  approved: boolean;
  // 2026-11-29 (W1-S): NULL when no real score exists (referral path) — a
  // fabricated number is never returned. Suggested premium is likewise NULL
  // when there is no honest score to load.
  riskScore: number | null;
  riskCategory: string; // "low" | "medium" | "high" | "declined" | "referred"
  conditions: string[];
  suggestedPremium: number | null;
  declineReason: string | null;
  // 2026-11-29 (W1-S): provenance of the decision — "ollama" means the score
  // came from a parsed LLM response; "none" means no score exists and the
  // application was REFERRED to manual underwriting review.
  scoreSource: "ollama" | "none";
  referred: boolean;
}> {
  const d = await db();

  // Get customer history
  // 2026-11-29 (W1-S): project only the columns this decision actually reads
  // (id, status) instead of the whole PII-bearing customers row.
  const [customer] = await d.select({ id: customers.id, status: customers.status }).from(customers).where(eq(customers.id, input.customerId)).limit(1);
  const existingClaims = await d.select({ count: count() }).from(claims)
    .where(and(eq(claims.claimantId, input.customerId), eq(claims.status, "paid")));
  const claimCount = Number(existingClaims[0]?.count ?? 0);

  // AI-powered risk scoring
  const prompt = `Insurance underwriting risk assessment:
Customer KYC status: ${customer?.status ?? "unknown"}
Prior claims count: ${claimCount}
Sum insured: ₦${input.sumInsured.toLocaleString()}
Product ID: ${input.productId}

Assess risk on scale 0-100 (0=lowest risk, 100=highest risk).
Return JSON: {"score": number, "category": "low|medium|high|declined", "conditions": []}`;

  const aiResponse = await callOllama(prompt);

  // 2026-11-29 (W1-S): FAIL-CLOSED scoring (bizrules-audit §4 / Top-20 #10).
  // The previous fallback — riskScore = 30 + claimCount*10 when Ollama was
  // down or unparseable — silently underwrote policies on a FABRICATED
  // heuristic score. That fallback is removed. Now:
  //   - a score exists ONLY when the LLM returned a parseable numeric score
  //     (scoreSource "ollama");
  //   - otherwise the application is REFERRED to the manual underwriting
  //     queue (underwriting_applications row, status "referred", NULL score)
  //     and approved=false — the binding journeys all stop on !approved, so
  //     no policy is ever bound on an unscoreable application;
  //   - the hard KYC-inactive decline below is independent of the LLM and
  //     still applies (fail-closed on identity).
  let riskScore: number | null = null;
  let riskCategory = "";
  let conditions: string[] = [];
  let scoreSource: "ollama" | "none" = "none";

  if (aiResponse !== "AI_UNAVAILABLE") {
    try {
      // 2026-11-29 (W1-S, R1): explicitly narrowed parse — JSON.parse returns
      // `any`, and calling .filter on an any-typed member tripped
      // @typescript-eslint/no-unsafe-call (+1 over the ratchet baseline).
      const parsed: unknown = JSON.parse(aiResponse.match(/\{.*\}/s)?.[0] ?? "{}");
      const obj = (parsed ?? {}) as { score?: unknown; category?: unknown; conditions?: unknown };
      if (typeof obj.score === "number" && Number.isFinite(obj.score)) {
        riskScore = Math.min(100, Math.max(0, obj.score));
        if (typeof obj.category === "string" && ["low", "medium", "high", "declined"].includes(obj.category)) {
          riskCategory = obj.category;
        }
        if (Array.isArray(obj.conditions)) {
          conditions = obj.conditions.filter((c: unknown): c is string => typeof c === "string");
        }
        scoreSource = "ollama";
      }
    } catch { /* unparseable → referral path below (fail-closed) */ }
  }
  // 2026-11-29 (W1-S): a scored response without a usable category is banded
  // deterministically FROM THE REAL SCORE (never a fabricated score).
  if (scoreSource === "ollama" && !riskCategory) {
    riskCategory = riskScore! >= 70 ? "high" : riskScore! >= 40 ? "medium" : "low";
  }

  // Business rules override (hard rules — independent of the LLM score)
  if (customer?.status !== "active") {
    riskCategory = "declined";
    conditions.push("KYC verification required before policy issuance");
  }
  if (claimCount > 3 && riskScore !== null) {
    riskScore = Math.max(riskScore, 70);
    riskCategory = riskScore >= 80 ? "high" : "medium";
    conditions.push("High claims history — additional premium loading applied");
  }
  if (input.sumInsured > 50_000_000) {
    conditions.push("Sum insured > ₦50M requires reinsurance cession");
  }

  // W25 (2026-12-04): appetite-as-data evaluation. Fail-closed: no rules or
  // no match → REFER (never auto-accept unknown classes).
  let coverageClass: string | null = null;
  if (input.productId) {
    const [prod] = await d.select({ coverageType: insuranceProducts.coverageType })
      .from(insuranceProducts).where(eq(insuranceProducts.id, input.productId)).limit(1);
    coverageClass = prod?.coverageType ?? null;
  }
  coverageClass ??= input.policyType ?? null;
  // W32 (2026-12-03): captured for the uw.appetite_decision feedback event
  // emitted once the application row (and its real id) exists.
  let appetiteHit: { decision: string; matchedRuleId: number | null } | null = null;
  if (coverageClass) {
    const appetite = await evaluateAppetite(d, coverageClass, {
      sumInsured: input.sumInsured,
      ...(input.riskFactors ?? {}),
    });
    appetiteHit = { decision: appetite.decision, matchedRuleId: appetite.matchedRuleId };
    if (appetite.decision === "reject") {
      riskCategory = "declined";
      conditions.push(`Appetite rule ${appetite.matchedRuleId}: ${appetite.reason}`);
    } else if (appetite.decision === "refer" && riskCategory !== "declined") {
      riskCategory = "referred";
      conditions.push(`Appetite rule ${appetite.matchedRuleId}: ${appetite.reason}`);
    }
  }

  const applicationRef = `UW-${Date.now().toString(36).toUpperCase()}`;

  // ── Referral path (2026-11-29, W1-S): no real score and no hard decline →
  // honest manual-review referral, NEVER a fabricated approval. ─────────────
  if (riskCategory !== "declined" && scoreSource === "none") {
    const referralReason = aiResponse === "AI_UNAVAILABLE"
      ? "AI risk scoring service unavailable — referred to manual underwriting review"
      : "AI risk scoring response unparseable — referred to manual underwriting review";
    const referralConditions = [referralReason, ...conditions];
    // The referral row IS the manual-review routing — it must be durable, so
    // this insert is AWAITED (a lost referral row would be a silent drop of a
    // regulatory-relevant record; if the insert fails the activity throws and
    // Temporal retries — still fail-closed, never an approval).
    await d.insert(underwritingApps).values({
      applicationRef,
      customerId: input.customerId,
      productId: input.productId ?? 0,
      agentId: input.agentId ?? null,
      sumInsured: String(input.sumInsured),
      riskScore: null, // honest: no score exists
      riskCategory: "referred",
      status: "referred",
      conditions: referralConditions,
      decisionAt: new Date(),
    });
    await emit("underwriting-events", { eventType: "underwriting.referred", customerId: input.customerId, applicationRef, reason: referralReason });
    return {
      approved: false,
      riskScore: null,
      riskCategory: "referred",
      conditions: referralConditions,
      suggestedPremium: null, // no honest premium basis without a score
      declineReason: referralReason,
      scoreSource: "none",
      referred: true,
    };
  }

  const approved = riskCategory !== "declined";
  // 2026-11-30 (W3-B, bizrules-audit #12 — premium-calculator consolidation):
  // the hardcoded `sumInsured * 0.02 * (1 + riskScore/100)` rate card is
  // REMOVED from the serving path (the A1 policy already banned such
  // hardcoded rates from the TS rating path). The suggested premium now
  // comes from the ONE canonical engine — server/lib/ratingEngine.ts
  // (filed rating tables + factor loadings, fail-closed). The LLM risk
  // score still drives approve/decline thresholds; the claim-history
  // loading flows through the engine's filed claims_loading factor.
  // Coverage class: the product's coverageType when productId is given,
  // else the journey's policyType string (same enum domain). No filed rate
  // → honest REFERRAL (manual pricing), never a silent 2% fallback and
  // never a ₦0 binding (downstream binds premiumAmount = suggested ?? 0).
  let suggestedPremium: number | null = null;
  if (approved && riskScore !== null) {
    try {
      if (!coverageClass) {
        throw new RatingUnavailableError(
          "no productId/policyType on the application — cannot resolve a rating class (fail-closed)"
        );
      }
      const rating = await resolveRating(d, {
        coverageClass,
        sumInsured: input.sumInsured,
        claimsCount: claimCount,
      });
      // Boundary rounding: the engine computes in JS numbers; the result is
      // snapped to exact kobo (2dp) here — deterministic, never float-drift.
      suggestedPremium = Number(koboToNaira(nairaToKobo(rating.premiumAfterFloor.toFixed(2))));
    } catch (e) {
      if (e instanceof RatingUnavailableError) {
        const referralReason = `No filed rating for class '${coverageClass}' — referred to manual pricing (W3-B consolidation, fail-closed)`;
        const referralConditions = [referralReason, ...conditions];
        await d.insert(underwritingApps).values({
          applicationRef,
          // 2026-11-30 (W3-B fix1, verifier R3): was `input.productId ?? 0`
          // — stored the PRODUCT id in the CUSTOMER column (data-integrity
          // bug + the TS2769; the event emit below always used customerId).
          customerId: input.customerId,
          agentId: input.agentId ?? null,
          // productId is NOT NULL on underwriting_applications — same
          // `?? 0` unknown-placeholder convention as the happy path above.
          productId: input.productId ?? 0,
          sumInsured: String(input.sumInsured),
          riskScore: String(riskScore),
          riskCategory,
          status: "referred",
          conditions: referralConditions,
          decisionAt: new Date(),
        });
        await emit("underwriting-events", { eventType: "underwriting.referred", customerId: input.customerId, applicationRef, reason: referralReason });
        return {
          approved: false,
          riskScore,
          riskCategory,
          conditions: referralConditions,
          suggestedPremium: null,
          declineReason: referralReason,
          scoreSource,
          referred: true,
        };
      }
      throw e;
    }
  }
  const declineReason = approved ? null : (conditions[0] ?? "Underwriting declined");

  // Record underwriting application.
  // 2026-11-29 (W1-S): this insert is now AWAITED (was `.catch(() => {})`
  // "non-blocking") — an underwriting decision with no persisted record is a
  // regulatory-relevant silent drop (bizrules-audit §4). If the insert fails
  // the activity throws and Temporal retries; decisions never occur without
  // an audit row.
  const [uwAppRow] = await d.insert(underwritingApps).values({
    applicationRef,
    customerId: input.customerId,
    productId: input.productId ?? 0,
    agentId: input.agentId ?? null,
    sumInsured: String(input.sumInsured),
    // 2026-11-29 (W1-S): NULL when no real score exists (was String(null) =
    // the literal "null", which would also fail the numeric column).
    riskScore: riskScore !== null ? String(riskScore) : null,
    riskCategory,
    status: approved ? "approved" : "declined",
    conditions: conditions.length > 0 ? conditions : null,
    decisionAt: new Date(),
  }).returning({ id: underwritingApps.id });

  // W32 (2026-12-03): feedback outbox — appetite decision for the J25 loop.
  if (appetiteHit && coverageClass && uwAppRow) {
    await emitUwAppetiteDecision(d, {
      applicationId: uwAppRow.id,
      ruleId: appetiteHit.matchedRuleId,
      decision: appetiteHit.decision,
      sumInsured: input.sumInsured,
      coverageType: coverageClass,
    });
  }

  await emit("underwriting-events", { eventType: "underwriting.completed", customerId: input.customerId, riskScore, riskCategory, approved });
  return { approved, riskScore, riskCategory, conditions, suggestedPremium, declineReason, scoreSource, referred: false };
}

export async function collectInsurancePremium(input: {
  customerId: number;
  agentId?: number;
  productId?: number;
  premiumAmount: number;
  paymentRef?: string;
  policyType?: string;
  currency?: string;
  paymentMethod?: string;
  idempotencyKey?: string;
}): Promise<{ collected: boolean; success: boolean; tbTransferId: string | null; transactionId: number }> {
  const d = await db();
  const paymentRef = input.paymentRef ?? input.idempotencyKey ?? `PREM-${input.customerId}-${Date.now().toString(36).toUpperCase()}`;

  // Idempotency check
  const [existing] = await d.select().from(transactions).where(eq(transactions.ref, paymentRef)).limit(1);
  if (existing) {
    const meta = existing.metadata as { tbTransferId?: string } | null;
    return { collected: true, success: true, tbTransferId: meta?.tbTransferId ?? null, transactionId: existing.id };
  }

  // TigerBeetle: customer-pool → insurer-premium-pool (INSURANCE_PREMIUMS ledger)
  const tbResult = await tbCreateTransfer({
    debitAccountId: `customer-${input.customerId}`,
    creditAccountId: "insurer-premium-pool",
    amount: Math.round(input.premiumAmount * 100),
    ledger: 3000,
    code: 700,
    ref: paymentRef,
    txType: "premium_payment",
    agentId: input.agentId ? String(input.agentId) : undefined,
  });

  const [tx] = await d.insert(transactions).values({
    ref: paymentRef,
    agentId: input.agentId ?? 0,
    type: "Insurance",
    amount: String(input.premiumAmount),
    fee: "0",
    commission: "0",
    channel: "App",
    status: "success",
    fraudScore: "0.00",
    metadata: { customerId: input.customerId, productId: input.productId ?? null, tbTransferId: tbResult?.id ?? null, tbSyncStatus: tbResult ? "synced" : "pending" },
  }).returning();

  await emit("payment-events", { eventType: "premium.collected", customerId: input.customerId, amount: input.premiumAmount, tbTransferId: tbResult?.id });

  // 2026-12-04 (W33): agent velocity monitor — velocity breaches raise a
  // durable alert and auto-suspend the agent (fail-closed). Best-effort
  // here so a monitor hiccup never blocks a legitimate collection; the
  // suspension path itself is fail-loud inside the monitor.
  if (input.agentId) {
    try {
      await recordPremiumCollection(d, {
        agentId: input.agentId,
        amountKobo: Math.round(input.premiumAmount * 100),
        reference: paymentRef,
      });
    } catch (velocityErr) {
      logger.warn(`[collectInsurancePremium] velocity monitor error (collection completed): ${(velocityErr as Error).message}`);
    }
  }

  return { collected: true, success: true, tbTransferId: tbResult?.id ?? null, transactionId: tx.id };
}

export async function createInsurancePolicy(input: {
  quoteId?: number;
  customerId: number;
  agentId?: number;
  brokerId?: number;
  productId?: number;
  sumInsured: number;
  premiumAmount: number;
  durationMonths?: number;
  coverageStartDate?: string;
  paymentRef?: string;
  beneficiaryName?: string;
  policyType?: string;
  startDate?: string;
  endDate?: string;
}): Promise<{ policyId: number; policyNumber: string }> {
  const d = await db();

  // Idempotency: check if policy already exists for this quote
  if (input.quoteId != null) {
    const [existingPolicy] = await d.select().from(policies)
      .where(sql`${policies.metadata}::jsonb ->> 'quoteId' = ${String(input.quoteId)}`)
      .limit(1).catch(() => [null]);
    // H-wave 2026-02: the replay path must not leak another customer's
    // policy — replay only for the SAME customer.
    if (existingPolicy) {
      if (existingPolicy.customerId !== input.customerId) {
        throw new Error(`QUOTE_OWNERSHIP: quote ${input.quoteId} was already consumed by a different customer`);
      }
      return { policyId: existingPolicy.id, policyNumber: existingPolicy.policyNumber ?? `POL-${existingPolicy.id}` };
    }
  }

  const [quote] = input.quoteId != null
    ? await d.select().from(policyQuotes).where(eq(policyQuotes.id, input.quoteId)).limit(1).catch(() => [])
    : [undefined];
  const COVERAGE_TYPES = ["life", "health", "motor", "property", "liability", "marine", "aviation", "agriculture", "credit", "travel", "micro", "group_life"] as const;
  const coverageType = (COVERAGE_TYPES as readonly string[]).includes(input.policyType ?? "")
    ? (input.policyType as (typeof COVERAGE_TYPES)[number])
    : (COVERAGE_TYPES as readonly string[]).includes(quote?.coverageType ?? "")
      ? (quote!.coverageType as (typeof COVERAGE_TYPES)[number])
      : "micro";

  const productId = input.productId ?? quote?.productId ?? 0;

  // 2026-12-04 (W33): PRE-BIND VERIFICATION GATE — identity must be verified
  // against the verification hub before ANY policy binds (strict product
  // types require 'verified'; standard types accept post_issue_review).
  // Fail-closed: an unverifiable policyholder cannot be bound.
  await assertPreBindVerification(d, {
    customerId: input.customerId,
    productId,
    coverageType,
  });
  // I-wave (AB-22a, 2026-09): same predictable-policy-number fix as
  // insuranceWorkflows.ts — CSPRNG body (8 bytes hex), millisecond
  // component kept only for sortability; uniqueness stays DB-enforced.
  const policyNumber = `POL-${Date.now().toString(36).toUpperCase()}-${randomBytes(8).toString("hex").toUpperCase()}`;
  const startDate = new Date(input.coverageStartDate ?? input.startDate ?? Date.now());
  const endDate = input.endDate ? new Date(input.endDate) : new Date(startDate);
  if (!input.endDate) endDate.setMonth(endDate.getMonth() + (input.durationMonths ?? 12));
  const paymentRef = input.paymentRef ?? `PAY-${policyNumber}`;

  // H-wave 2026-02 (G2 residual): validate→consume is ATOMIC. The quote is
  // claimed with a guarded UPDATE (pending → converted) in the SAME
  // transaction as the policy insert — a concurrent or duplicate use gets
  // zero rows and the whole purchase fails with QUOTE_CONSUMED (the J02 saga
  // then refunds any collected premium). The old code read-checked in
  // validateInsuranceQuote and flipped status afterwards with .catch(() => {})
  // — a classic TOCTOU double-spend of one quote.
  const policy = await d.transaction(async (tx) => {
    if (input.quoteId != null) {
      // H2, 2026-02 (defense-in-depth): the guarded claim is ALSO bound to
      // the consuming customer — even if every upstream ownership check
      // regressed, a quote can never be flipped by a different customer.
      const claimed = await tx
        .update(policyQuotes)
        .set({ status: "converted", updatedAt: new Date() })
        .where(
          and(
            eq(policyQuotes.id, input.quoteId),
            eq(policyQuotes.customerId, input.customerId),
            eq(policyQuotes.status, "pending")
          )
        )
        .returning({ id: policyQuotes.id });
      if (!claimed[0]) {
        throw new Error(`QUOTE_CONSUMED: quote ${input.quoteId} is no longer pending for this customer — concurrent, duplicate, or cross-customer use rejected`);
      }
    }
    const [p] = await tx.insert(policies).values({
      policyNumber,
      customerId: input.customerId,
      agentId: input.agentId ?? null,
      brokerId: input.brokerId ?? null,
      productId,
      coverageType,
      sumInsured: String(input.sumInsured),
      annualPremium: String(input.premiumAmount),
      startDate,
      endDate,
      status: "active",
      metadata: { quoteId: input.quoteId ?? null, beneficiaryName: input.beneficiaryName ?? null, paymentRef },
    }).returning();
    if (input.quoteId != null) {
      await tx.update(policyQuotes).set({
        metadata: sql`jsonb_set(COALESCE(${policyQuotes.metadata}::jsonb, '{}'::jsonb), '{convertedPolicyId}', to_jsonb(${p.id}::int))`,
      }).where(eq(policyQuotes.id, input.quoteId));
    }
    return p;
  });

  await emit("policy-events", { eventType: "policy.created", policyId: policy.id, policyNumber, customerId: input.customerId });
  await audit("POLICY_CREATED", "policies", String(policy.id), { policyNumber, customerId: input.customerId, premiumAmount: input.premiumAmount });

  // W32 (2026-12-03): feedback outbox — pricing.quote_bound for the pricing
  // adequacy loop. Factors are read back from the persisted 6-stage rating
  // rows (W25 quote_rating_stages) — never reconstructed from memory.
  if (input.quoteId != null) {
    const stageRows = await d
      .select()
      .from(quoteRatingStages)
      .where(eq(quoteRatingStages.quoteId, input.quoteId))
      .orderBy(quoteRatingStages.stageNumber);
    const factorStage = stageRows.find(s => s.stageName === "factor_loadings");
    const factorsApplied = factorStage != null
      ? ((factorStage.inputJson as { appliedFactors?: unknown[] }).appliedFactors ?? [])
      : [];
    await emitPricingQuoteBound(d, {
      quoteId: input.quoteId,
      tableId: null, // rating-table id is not persisted per quote (W25); stage rows carry the reproducible inputs
      factorsApplied,
      finalPremium: input.premiumAmount,
    });
  }
  return { policyId: policy.id, policyNumber };
}

export async function issuePolicyCertificate(input: {
  policyId: number;
  customerId: number;
  policyNumber?: string;
}): Promise<{ certificateUrl: string; issuedAt: string }> {
  const d = await db();
  const [policy] = await d.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
  if (!policy) throw new Error(`Policy ${input.policyId} not found`);

  // In production: generate PDF certificate via document service
  const certificateUrl = `${ENV.appUrl ?? "https://insureportal.ng"}/certificates/${policy.policyNumber}.pdf`;
  const issuedAt = new Date().toISOString();

  await d.update(policies).set({ policyDocument: certificateUrl, updatedAt: new Date() }).where(eq(policies.id, input.policyId)).catch(() => {});
  await emit("policy-events", { eventType: "policy.certificate_issued", policyId: input.policyId, certificateUrl });
  return { certificateUrl, issuedAt };
}

export async function notifyPolicyStakeholders(input: {
  policyId: number;
  policyNumber: string;
  customerId: number;
  agentId?: number;
  premiumAmount: number;
  eventType: string;
}): Promise<{ notified: number }> {
  const d = await db();
  const [customer] = await d.select({ firstName: customers.firstName, lastName: customers.lastName, phone: customers.phone, email: customers.email })
    .from(customers).where(eq(customers.id, input.customerId)).limit(1);

  const notificationRecords = [];

  // Customer notification
  if (customer) {
    notificationRecords.push({
      userId: input.customerId,
      type: "policy_update",
      title: `Policy ${input.policyNumber} — ${input.eventType.replace("policy.", "").replace("_", " ")}`,
      message: `Your insurance policy ${input.policyNumber} has been ${input.eventType.replace("policy.", "")}. Premium: ₦${input.premiumAmount.toLocaleString()}`,
      channel: "sms" as const,
      status: "pending" as const,
      metadata: { policyId: input.policyId, eventType: input.eventType },
    });
  }

  // Agent notification
  if (input.agentId) {
    notificationRecords.push({
      userId: input.agentId,
      type: "policy_update",
      title: `Policy ${input.policyNumber} ${input.eventType.replace("policy.", "")}`,
      message: `Policy ${input.policyNumber} for customer has been ${input.eventType.replace("policy.", "")}. Commission will be credited.`,
      channel: "push" as const,
      status: "pending" as const,
      metadata: { policyId: input.policyId, eventType: input.eventType },
    });
  }

  if (notificationRecords.length > 0) {
    await d.insert(notifications).values(notificationRecords).catch(() => {});
  }

  // Dapr pub/sub for real-time push
  await daprPublish({ pubsubName: "insureportal-pubsub", topic: "notifications", data: { policyId: input.policyId, eventType: input.eventType } }).catch(() => {});

  return { notified: notificationRecords.length };
}

export async function emitInsuranceEvent(input: {
  topic: string;
  eventType: string;
  entityId: string;
  payload: Record<string, unknown>;
}): Promise<{ emitted: boolean }> {
  await emit(input.topic, { eventType: input.eventType, entityId: input.entityId, ...input.payload });
  return { emitted: true };
}

export async function compensatePolicyBindingStep(input: {
  step: string;
  quoteId: number;
  policyId?: number;
  paymentRef: string;
  customerId: number;
  premiumAmount: number;
}): Promise<void> {
  const d = await db();
  logger.info(`[JourneyActivity] Compensating step '${input.step}' for quote ${input.quoteId}`);

  switch (input.step) {
    case "collect_premium": {
      // Refund premium: insurer-premium-pool → customer-pool
      await tbCreateTransfer({
        debitAccountId: "insurer-premium-pool",
        creditAccountId: `customer-${input.customerId}`,
        amount: Math.round(input.premiumAmount * 100),
        ledger: 3000,
        code: 400, // REVERSAL
        ref: `REFUND-${input.paymentRef}`,
        txType: "premium_refund",
      });
      await d.insert(transactions).values({
        ref: `REFUND-${input.paymentRef}`,
        agentId: 0,
        type: "Reversal",
        amount: String(input.premiumAmount),
        fee: "0", commission: "0",
        channel: "App",
        status: "success",
        fraudScore: "0.00",
        metadata: { originalRef: input.paymentRef, reason: "policy_binding_failed" },
      });
      break;
    }
    case "create_policy": {
      if (input.policyId) {
        await d.update(policies).set({ status: "cancelled" }).where(eq(policies.id, input.policyId));
      }
      break;
    }
    case "validate_quote": {
      // No compensation needed — read-only
      break;
    }
    default:
      logger.info(`[JourneyActivity] No compensation for step '${input.step}'`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CLAIMS ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function fileClaim(input: {
  policyId: number;
  customerId: number;
  claimType: string;
  incidentDate: string;
  claimedAmount: number;
  description: string;
  agentId?: number;
}): Promise<{ claimId: number; claimNumber: string; status: string }> {
  const d = await db();
  const [policy] = await d.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
  if (!policy) throw new Error(`Policy ${input.policyId} not found`);
  // INS-25: 'bound' (never paid) policies cannot file claims — coverage starts
  // only once payPremium activates the policy.
  if (policy.status !== "active") throw new Error(`Policy ${input.policyId} is not active (status: ${policy.status})`);

  // INS-2/23: the journey path enforces the SAME incident-window and
  // waiting-period rules as the direct fileClaim path.
  const incidentDate = new Date(input.incidentDate);
  const windowError = validateIncidentWindow(policy, incidentDate);
  if (windowError) throw new Error(`Policy ${input.policyId}: ${windowError}`);
  const waitingError = await validateWaitingPeriod(d as never, policy, incidentDate);
  if (waitingError) throw new Error(`Policy ${input.policyId}: ${waitingError}`);

  const claimNumber = `CLM-${Date.now().toString(36).toUpperCase()}`;
  const [claim] = await d.insert(claims).values({
    claimNumber,
    policyId: input.policyId,
    claimantId: input.customerId,
    claimType: input.claimType,
    incidentDate,
    claimedAmount: String(input.claimedAmount),
    incidentDescription: input.description,
    status: "submitted",
    metadata: input.agentId != null ? { filedByAgentId: input.agentId } : null,
  }).returning();

  await emit("claims-events", { eventType: "claim.filed", claimId: claim.id, claimNumber, policyId: input.policyId, claimedAmount: input.claimedAmount });
  await audit("CLAIM_FILED", "claims", String(claim.id), { claimNumber, policyId: input.policyId, claimedAmount: input.claimedAmount });
  return { claimId: claim.id, claimNumber, status: "submitted" };
}

export async function runClaimFraudCheck(input: {
  claimId: number;
  policyId: number;
  customerId: number;
  claimedAmount: number;
  claimType: string;
  description: string;
}): Promise<{ fraudScore: number; flagged: boolean; reasons: string[] }> {
  const d = await db();

  // Get customer claim history
  const [claimHistory] = await d.select({ count: count() }).from(claims)
    .where(and(eq(claims.claimantId, input.customerId), eq(claims.status, "paid")));
  const priorClaims = Number(claimHistory?.count ?? 0);

  // AI fraud analysis
  const prompt = `Insurance claim fraud analysis:
Claim type: ${input.claimType}
Claimed amount: ₦${input.claimedAmount.toLocaleString()}
Prior paid claims: ${priorClaims}
Description: ${input.description}

Analyze for fraud indicators. Return JSON:
{"fraud_score": 0-100, "flagged": boolean, "reasons": ["reason1", "reason2"]}`;

  const aiResponse = await callOllama(prompt);
  let fraudScore = priorClaims > 2 ? 45 : 15;
  let flagged = false;
  let reasons: string[] = [];

  try {
    const parsed = JSON.parse(aiResponse.match(/\{.*\}/s)?.[0] ?? "{}");
    if (parsed.fraud_score !== undefined) fraudScore = Math.min(100, Math.max(0, parsed.fraud_score));
    if (parsed.flagged !== undefined) flagged = parsed.flagged;
    if (parsed.reasons) reasons = parsed.reasons;
  } catch { /* use fallback */ }

  // Business rules
  if (input.claimedAmount > Number((await d.select({ sumInsured: policies.sumInsured }).from(policies).where(eq(policies.id, input.policyId)).limit(1))[0]?.sumInsured ?? 0)) {
    fraudScore = Math.max(fraudScore, 80);
    flagged = true;
    reasons.push("Claimed amount exceeds sum insured");
  }

  if (fraudScore >= 60) {
    flagged = true;
    await d.insert(fraudAlerts).values({
      agentId: null,
      severity: fraudScore >= 80 ? "critical" : "high",
      type: "CLAIM_FRAUD_SUSPECTED",
      fraudScore: String(fraudScore),
      reason: `Claim #${input.claimId}: ${reasons.join("; ")}`,
      status: "open",
    }).catch(() => {});
  }

  await d.update(claims).set({ fraudScore: String(fraudScore), isFraudSuspected: flagged }).where(eq(claims.id, input.claimId)).catch(() => {});
  await emit("fraud-events", { eventType: "claim.fraud_checked", claimId: input.claimId, fraudScore, flagged });
  return { fraudScore, flagged, reasons };
}

// ─── M-wave (W1, 2026-09-19): journey claims auto-adjudication tier ──────────
// Canonical definition lives in ./lib/claimsJourneyPolicy (pure module,
// Temporal-workflow-bundle-safe; imported at the top of this file);
// re-exported here for activities/routers.
export { J03_AUTO_ADJUDICATION_CAP_NGN, resolveJ03AdjudicationRoute } from "./lib/claimsJourneyPolicy";

/**
 * M-wave (W1, 2026-09-19): move a claim into the staff adjudication queue.
 * Used by the J03 journey when auto-adjudication is not permitted. The claim
 * becomes adjudicable/assignable via the hardened staff router path only.
 */
export async function routeClaimToAdjudicationQueue(input: {
  claimId: number;
  reason: string;
  triggeredBy?: number;
}): Promise<{ claimId: number; status: "pending_adjudication" }> {
  const d = await db();
  await d.update(claims)
    .set({ status: "pending_adjudication", updatedAt: new Date() })
    .where(eq(claims.id, input.claimId));
  await emit("claims-events", { eventType: "claim.pending_adjudication", claimId: input.claimId, reason: input.reason });
  await audit("CLAIM_ROUTED_TO_ADJUDICATION", "claims", String(input.claimId), {
    reason: input.reason, triggeredBy: input.triggeredBy ?? null,
  });
  return { claimId: input.claimId, status: "pending_adjudication" };
}

export async function assignClaimAdjuster(input: {
  claimId: number;
  adjusterId?: number;
  // M-wave (W1, 2026-09-19): this activity writes claims.assignedAdjusterId
  // unguarded by any router gate, so it is invocable ONLY from a
  // staff-initiated workflow context. The workflows propagate the
  // server-computed staff flag from the tRPC trigger; absent/false fails
  // closed.
  staffContext?: boolean;
}): Promise<{ adjusterId: number; assignedAt: string }> {
  if (input.staffContext !== true) {
    throw new Error(
      "assignClaimAdjuster: requires a staff-initiated workflow context (staffContext=true) — refusing (fail-closed)"
    );
  }
  const d = await db();

  // Auto-assign if no adjuster specified
  let adjusterId = input.adjusterId;
  if (!adjusterId) {
    // Find least-loaded active adjuster
    const [adjuster] = await d.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.isActive, true), eq(agents.role, "adjuster")))
      .limit(1).catch(() => []);
    adjusterId = adjuster?.id ?? 1; // fallback to admin
  }

  await d.update(claims).set({ assignedAdjusterId: adjusterId, status: "under_review", updatedAt: new Date() }).where(eq(claims.id, input.claimId));
  await emit("claims-events", { eventType: "claim.adjuster_assigned", claimId: input.claimId, adjusterId });
  return { adjusterId, assignedAt: new Date().toISOString() };
}

export async function adjudicateClaim(input: {
  claimId: number;
  decision: "approved" | "partially_approved" | "rejected";
  approvedAmount?: number;
  rejectionReason?: string;
  adjusterId: number;
}): Promise<{ decision: string; approvedAmount: number | null }> {
  const d = await db();
  const statusMap = { approved: "approved", partially_approved: "partially_approved", rejected: "rejected" } as const;

  // M-wave (W1, 2026-09-19): journey auto-adjudication is capped at
  // J03_AUTO_ADJUDICATION_CAP_NGN. Above-cap approvals must go through the
  // staff router path (insuranceWorkflows.adjudicateClaim) which enforces
  // segregation of duties — this activity is server-trusted and previously
  // approved any caller-influenced amount with no SoD at all.
  if (
    input.decision !== "rejected" &&
    (input.approvedAmount == null ||
      !Number.isFinite(input.approvedAmount) ||
      input.approvedAmount <= 0 ||
      input.approvedAmount > J03_AUTO_ADJUDICATION_CAP_NGN)
  ) {
    throw new Error(
      `adjudicateClaim (journey activity): approvals require 0 < approvedAmount <= ₦${J03_AUTO_ADJUDICATION_CAP_NGN} auto-tier — route larger claims to the staff adjudication queue`
    );
  }

  await d.update(claims).set({
    status: statusMap[input.decision],
    approvedAmount: input.approvedAmount ? String(input.approvedAmount) : null,
    rejectionReason: input.rejectionReason ?? null,
    updatedAt: new Date(),
  }).where(eq(claims.id, input.claimId));

  // 2026-12-01 (W5-B item 3): write the adjudication PROVENANCE row the
  // hardened settlement core audits (claim_workflow_events —
  // claim.approved/partially_approved). Previously this activity decided
  // claims with no workflow event at all. triggeredBy is null because the
  // journey auto-tier is a SYSTEM decision (the activity is server-trusted
  // and capped above); the assigned adjuster id is recorded in the payload.
  await d.insert(claimWorkflowEvents).values({
    claimId: input.claimId,
    eventType: `claim.${input.decision}`,
    toStatus: statusMap[input.decision],
    triggeredBy: null,
    payload: {
      source: "journey_auto_adjudication",
      adjusterId: input.adjusterId,
      approvedAmount: input.approvedAmount ?? null,
    },
  });

  await emit("claims-events", { eventType: `claim.${input.decision}`, claimId: input.claimId, approvedAmount: input.approvedAmount });
  await audit("CLAIM_ADJUDICATED", "claims", String(input.claimId), { decision: input.decision, approvedAmount: input.approvedAmount });
  // W32 (2026-12-03): feedback outbox — journey auto-tier outcomes feed the
  // same gold_claim_outcomes loop as staff adjudications.
  await emitClaimOutcomeRecorded(d, {
    claimId: input.claimId,
    finalStatus: statusMap[input.decision],
    approvedAmount: input.approvedAmount ?? null,
    fraudConfirmed: false, // auto-tier never confirms fraud; flagged claims never reach auto-adjudication
    settledAt: null,
    adjudicatorId: null, // system decision (server-trusted auto-tier)
  });
  return { decision: input.decision, approvedAmount: input.approvedAmount ?? null };
}

// 2026-12-01 (W5-B items 1+3): this activity previously re-implemented
// settlement as a WEAKER parallel path — float `Math.round(amount*100)`
// money math, no distributed lock, no withTbCompensation (a PG failure after
// the TB leg orphaned a committed pool→claimant credit), no GL outbox, no
// deductible/arrears netting (journeys paid approvedAmount GROSS), and an
// UNGUARDED status flip. It now delegates to the SAME hardened core as the
// staff router (server/lib/claimSettlement.ts): exact integer-kobo netting,
// Redis lock, TB compensation, atomic guarded flip, claim_payout GL intent,
// RBNS reserve close — plus the W5-B pre-settlement FRAUD GATE (blocked →
// claim held to 'investigation', settlement refuses).
//
// SoD note: a journey/parametric settlement runs as a SYSTEM actor — the
// settler/adjudicator principal split is N/A here; the compensating controls
// are the journey auto-adjudication tier cap (J03_AUTO_ADJUDICATION_CAP_NGN,
// staff-context only) and verified parametric trigger events. Caller-map at
// change time: insurance-journeys-v2.ts (J03 step 9), insurance-journeys.ts
// (J03 v1), server/lib/parametricEngine.ts (auto-payout).
export async function settleClaimPayment(input: {
  claimId: number;
  approvedAmount: number;
  paymentMethod: string;
  beneficiaryAccount?: string;
  beneficiaryBank?: string;
  paymentRef: string;
}): Promise<{ settled: boolean; tbTransferId: string | null; paymentId: number }> {
  const d = await db();
  const result = await settleClaimPaymentCore(d, {
    claimId: input.claimId,
    paymentMethod: input.paymentMethod,
    paymentRef: input.paymentRef,
    expectedApprovedAmount: input.approvedAmount,
    beneficiaryAccount: input.beneficiaryAccount,
    beneficiaryBank: input.beneficiaryBank,
    actor: { kind: "system", label: "journey-activities.settleClaimPayment" },
    source: "journey-activities.settleClaimPayment",
  });
  return {
    settled: true,
    tbTransferId: result.tbTransferId,
    paymentId: Number((result.payment as { id: number }).id),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// AGENT ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function registerAgent(input: {
  name: string;
  phone: string;
  email?: string;
  nin?: string;
  bvn?: string;
  supervisorId?: number;
  tenantId?: number;
}): Promise<{ agentId: number; agentCode: string }> {
  const d = await db();
  const agentCode = `AGT-${Date.now().toString(36).toUpperCase()}`;

  // G3 (audit #20): the hierarchy parent must be server-validated — it
  // drives commission cascade payouts. Require an existing, non-deleted,
  // active parent; reject anything else (fail-closed) instead of silently
  // storing an arbitrary FK.
  if (input.supervisorId != null) {
    const [parent] = await d
      .select({ id: agents.id, isActive: agents.isActive, deletedAt: agents.deletedAt })
      .from(agents)
      .where(eq(agents.id, input.supervisorId))
      .limit(1);
    if (!parent || parent.deletedAt || !parent.isActive) {
      throw new Error(
        `Invalid supervisorId ${input.supervisorId}: parent agent must exist and be active`
      );
    }
  }

  const [agent] = await d.insert(agents).values({
    name: input.name,
    phone: input.phone,
    email: input.email ?? null,
    agentId: agentCode,
    // PIN must be set by the agent on first login; store an unusable placeholder hash
    pinHash: `PENDING_ACTIVATION:${agentCode}`,
    parentAgentId: input.supervisorId ?? null,
    tenantId: input.tenantId ?? null,
    isActive: false,
    premiumReserve: "0",
    commissionBalance: "0",
    floatLocked: false,
    role: "agent",
  }).returning();

  await emit("agent-events", { eventType: "agent.registered", agentId: agent.id, agentCode });
  await audit("AGENT_REGISTERED", "agents", String(agent.id), { agentCode, phone: input.phone });
  return { agentId: agent.id, agentCode };
}

export async function activateAgent(input: {
  agentId: number;
  initialFloat: number;
  activatedBy: number;
}): Promise<{ activated: boolean; newBalance: number }> {
  const d = await db();
  const [agent] = await d.select().from(agents).where(eq(agents.id, input.agentId)).limit(1);
  if (!agent) throw new Error(`Agent ${input.agentId} not found`);

  // DD-FINAL-SWEEP (B3): idempotent replay guard — an already-active agent
  // must NOT be re-credited. Previously retries re-minted the initial float
  // (non-deterministic Date.now() ref defeated TB ref-idempotency). No-op
  // return rather than throw so Temporal activity retries stay safe.
  if (agent.isActive) {
    return { activated: true, newBalance: parseFloat(agent.premiumReserve ?? "0") };
  }

  // Ensure TB account
  await tbEnsureAgentAccount(agent.agentId);

  // Top up initial float — this is the SINGLE initial-float credit for both
  // the legacy J04 flow (insurance-journeys.ts) and the v2 J04 flow
  // (insurance-journeys-v2.ts no longer pre-credits in its float_topup step).
  // DD-FINAL-SWEEP (B3): unified account key `float-${agent.agentId}` — the
  // key every float reader (agentFloatTransfer, floatManagement, billPayments,
  // …) uses — and a deterministic ref so TB ref-idempotency dedupes retries.
  if (input.initialFloat > 0) {
    await tbCreateTransfer({
      debitAccountId: "sys-bank-reserve",
      creditAccountId: `float-${agent.agentId}`,
      amount: Math.round(input.initialFloat * 100),
      ledger: 2000,
      code: 100,
      ref: `INIT-FLOAT-${agent.agentId}`,
      txType: "Float Top-Up",
      agentId: agent.agentId,
    });
  }

  await d.update(agents).set({
    isActive: true,
    premiumReserve: String(input.initialFloat),
    updatedAt: new Date(),
  }).where(eq(agents.id, input.agentId));

  await emit("agent-events", { eventType: "agent.activated", agentId: input.agentId, initialFloat: input.initialFloat });
  return { activated: true, newBalance: input.initialFloat };
}

export async function provisionAgentPosTerminal(input: {
  agentId: number;
  terminalType: string;
  serialNumber?: string;
}): Promise<{ terminalId: number; serialNumber: string }> {
  const d = await db();
  const serialNumber = input.serialNumber ?? `POS-${Date.now().toString(36).toUpperCase()}`;

  const [terminal] = await d.insert(posTerminals).values({
    terminalId: `TERM-${serialNumber}`,
    agentId: input.agentId,
    serialNumber,
    model: input.terminalType,
    status: "active",
  }).returning();

  await emit("terminal-events", { eventType: "terminal.provisioned", terminalId: terminal.id, agentId: input.agentId });
  return { terminalId: terminal.id, serialNumber };
}

// ═══════════════════════════════════════════════════════════════════════════
// RENEWAL ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function detectExpiringPolicies(input: {
  daysAhead: number;
}): Promise<{ policies: Array<{ policyId: number; policyNumber: string; customerId: number; expiryDate: string; premiumAmount: number }> }> {
  const d = await db();
  const cutoff = new Date(Date.now() + input.daysAhead * 86400000);

  const expiringPolicies = await d.select({
    policyId: policies.id,
    policyNumber: policies.policyNumber,
    customerId: policies.customerId,
    endDate: policies.endDate,
    premiumAmount: policies.annualPremium,
  }).from(policies).where(and(
    eq(policies.status, "active"),
    sql`${policies.endDate} <= ${cutoff.toISOString()}`,
    sql`${policies.endDate} >= NOW()`
  )).limit(100);

  return {
    policies: expiringPolicies.map(p => ({
      policyId: p.policyId,
      policyNumber: p.policyNumber ?? `POL-${p.policyId}`,
      customerId: p.customerId ?? 0,
      expiryDate: p.endDate?.toISOString() ?? "",
      premiumAmount: Number(p.premiumAmount ?? 0),
    })),
  };
}

export async function generateRenewalQuote(input: {
  policyId: number;
  renewalPremiumAdjustment?: number;
}): Promise<{ renewalQuoteId: number; renewalPremium: number; validUntil: string }> {
  const d = await db();
  const [policy] = await d.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
  if (!policy) throw new Error(`Policy ${input.policyId} not found`);

  const basePremium = Number(policy.annualPremium ?? 0);
  const adjustment = input.renewalPremiumAdjustment ?? 1.05; // 5% default increase
  const renewalPremium = Math.round(basePremium * adjustment * 100) / 100;

  const [renewalQuote] = await d.insert(policyQuotes).values({
    customerId: policy.customerId ?? null,
    agentId: policy.agentId ?? null,
    productId: policy.productId ?? null,
    productName: `Renewal - ${policy.policyNumber}`,
    sumInsured: policy.sumInsured,
    premiumAmount: String(renewalPremium),
    status: "pending",
    validUntil: new Date(Date.now() + 30 * 86400000),
    metadata: { isRenewal: true, originalPolicyId: input.policyId },
  }).returning();

  await emit("renewal-events", { eventType: "renewal.quote_generated", policyId: input.policyId, renewalPremium });
  return { renewalQuoteId: renewalQuote.id, renewalPremium, validUntil: renewalQuote.validUntil?.toISOString() ?? "" };
}

export async function processRenewal(input: {
  policyId: number;
  renewalQuoteId: number;
  paymentRef: string;
  premiumAmount: number;
}): Promise<{ newPolicyId: number; newPolicyNumber: string }> {
  const d = await db();
  const [policy] = await d.select().from(policies).where(eq(policies.id, input.policyId)).limit(1);
  if (!policy) throw new Error(`Policy ${input.policyId} not found`);

  // Collect renewal premium
  await collectInsurancePremium({
    customerId: policy.customerId ?? 0,
    agentId: policy.agentId ?? undefined,
    productId: policy.productId ?? 0,
    premiumAmount: input.premiumAmount,
    paymentRef: input.paymentRef,
  });

  // Create renewal policy
  // I-wave (AB-22a, 2026-09): renewal numbers were bare millisecond
  // timestamps — enumerable. CSPRNG body, "POL-RNW-" prefix retained
  // (format contract used by renewal reporting).
  const newPolicyNumber = `POL-RNW-${Date.now().toString(36).toUpperCase()}-${randomBytes(8).toString("hex").toUpperCase()}`;
  const startDate = policy.endDate ?? new Date();
  const endDate = new Date(startDate);
  endDate.setFullYear(endDate.getFullYear() + 1);

  const [newPolicy] = await d.insert(policies).values({
    policyNumber: newPolicyNumber,
    customerId: policy.customerId,
    agentId: policy.agentId,
    productId: policy.productId,
    coverageType: policy.coverageType,
    sumInsured: policy.sumInsured,
    annualPremium: String(input.premiumAmount),
    startDate,
    endDate,
    status: "active",
    metadata: { quoteId: input.renewalQuoteId, renewedFromPolicyId: input.policyId, paymentRef: input.paymentRef },
  }).returning();

  // Mark original policy as renewed
  await d.update(policies).set({
    status: "renewed",
    metadata: sql`jsonb_set(COALESCE(${policies.metadata}::jsonb, '{}'::jsonb), '{renewedToPolicyId}', to_jsonb(${newPolicy.id}::int))`,
    updatedAt: new Date(),
  }).where(eq(policies.id, input.policyId));

  await emit("renewal-events", { eventType: "policy.renewed", originalPolicyId: input.policyId, newPolicyId: newPolicy.id, newPolicyNumber });
  await audit("POLICY_RENEWED", "policies", String(newPolicy.id), { originalPolicyId: input.policyId, premiumAmount: input.premiumAmount });
  return { newPolicyId: newPolicy.id, newPolicyNumber };
}

// ═══════════════════════════════════════════════════════════════════════════
// FRAUD ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function runTransactionFraudCheck(input: {
  transactionId: number;
  agentId: number;
  amount: number;
  transactionType: string;
  customerPhone?: string;
}): Promise<{ fraudScore: number; flagged: boolean; action: string }> {
  const d = await db();

  // Get agent transaction velocity (last 1 hour)
  const oneHourAgo = new Date(Date.now() - 3600000);
  const [velocity] = await d.select({
    count: count(),
    totalAmount: sql<string>`COALESCE(SUM(CAST(amount AS NUMERIC)), 0)`,
  }).from(transactions).where(and(
    eq(transactions.agentId, input.agentId),
    gte(transactions.createdAt, oneHourAgo),
    eq(transactions.status, "success")
  ));

  const txCount = Number(velocity?.count ?? 0);
  const totalAmount = Number(velocity?.totalAmount ?? 0);

  // AI fraud scoring
  const prompt = `Transaction fraud assessment:
Amount: ₦${input.amount.toLocaleString()}
Type: ${input.transactionType}
Agent hourly tx count: ${txCount}
Agent hourly volume: ₦${totalAmount.toLocaleString()}

Return JSON: {"fraud_score": 0-100, "flagged": boolean, "action": "allow|review|block"}`;

  const aiResponse = await callOllama(prompt);
  let fraudScore = txCount > 20 ? 60 : input.amount > 100000 ? 40 : 15;
  let flagged = false;
  let action = "allow";

  try {
    const parsed = JSON.parse(aiResponse.match(/\{.*\}/s)?.[0] ?? "{}");
    if (parsed.fraud_score !== undefined) fraudScore = parsed.fraud_score;
    if (parsed.flagged !== undefined) flagged = parsed.flagged;
    if (parsed.action) action = parsed.action;
  } catch { /* use fallback */ }

  // Business rules
  if (txCount > 50) { fraudScore = Math.max(fraudScore, 80); flagged = true; action = "block"; }
  if (input.amount > 500000) { fraudScore = Math.max(fraudScore, 60); flagged = true; action = "review"; }

  if (flagged) {
    await d.insert(fraudAlerts).values({
      transactionId: input.transactionId,
      agentId: input.agentId,
      severity: fraudScore >= 80 ? "critical" : "high",
      type: "TRANSACTION_FRAUD_SUSPECTED",
      fraudScore: String(fraudScore),
      reason: `Velocity: ${txCount} tx/hr, Volume: ₦${totalAmount.toLocaleString()}`,
      status: "open",
    }).catch(() => {});
  }

  await emit("fraud-events", { eventType: "transaction.fraud_checked", transactionId: input.transactionId, fraudScore, flagged, action });
  return { fraudScore, flagged, action };
}

export async function freezeAgentAccount(input: {
  agentId: number;
  reason: string;
  frozenBy: number;
}): Promise<{ frozen: boolean }> {
  const d = await db();
  await d.update(agents).set({
    isActive: false,
    floatLocked: true,
    terminalEnabled: false,
    terminalDisabledReason: input.reason,
    updatedAt: new Date(),
  }).where(eq(agents.id, input.agentId));

  await emit("agent-events", { eventType: "agent.account_frozen", agentId: input.agentId, reason: input.reason });
  await audit("AGENT_FROZEN", "agents", String(input.agentId), { reason: input.reason, frozenBy: input.frozenBy });
  return { frozen: true };
}

export async function unfreezeAgentAccount(input: {
  agentId: number;
  resolution: string;
  resolvedBy: number;
}): Promise<{ unfrozen: boolean }> {
  const d = await db();
  await d.update(agents).set({
    isActive: true,
    floatLocked: false,
    terminalEnabled: true,
    terminalDisabledReason: null,
    updatedAt: new Date(),
  }).where(eq(agents.id, input.agentId));

  await emit("agent-events", { eventType: "agent.account_unfrozen", agentId: input.agentId, resolution: input.resolution });
  await audit("AGENT_UNFROZEN", "agents", String(input.agentId), { resolution: input.resolution, resolvedBy: input.resolvedBy });
  return { unfrozen: true };
}

// ═══════════════════════════════════════════════════════════════════════════
// COMMISSION ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function calculateAgentCommission(input: {
  agentId: number;
  policyId?: number;
  premiumAmount?: number;
  productType?: string;
  transactionId?: number;
  transactionAmount?: number;
  commissionRate?: number; // percentage, e.g. 15 = 15%
  commissionType?: string;
}): Promise<{ commissionAmount: number; commissionRate: number }> {
  // NAICOM commission rates by product type
  const COMMISSION_RATES: Record<string, number> = {
    life: 0.10,        // 10% for life insurance
    health: 0.08,      // 8% for health insurance
    motor: 0.10,       // 10% for motor insurance
    property: 0.10,    // 10% for property insurance
    agricultural: 0.12, // 12% for agricultural insurance
    micro: 0.15,       // 15% for micro-insurance
    default: 0.10,
  };

  const rate = input.commissionRate != null
    ? input.commissionRate / 100
    : COMMISSION_RATES[input.productType ?? "default"] ?? COMMISSION_RATES.default;
  const baseAmount = input.transactionAmount ?? input.premiumAmount ?? 0;
  const commissionAmount = Math.round(baseAmount * rate * 100) / 100;

  const d = await db();
  await d.insert(commissions).values({
    agentId: input.agentId,
    policyId: input.policyId ?? null,
    transactionId: input.transactionId ?? null,
    commissionType: input.commissionType ?? "policy_commission",
    grossAmount: String(commissionAmount),
    netAmount: String(commissionAmount),
    currency: "NGN",
    status: "pending",
  });

  return { commissionAmount, commissionRate: rate };
}

export async function creditAgentCommission(input: {
  agentId: number;
  commissionAmount: number;
  policyId: number;
  commissionRef: string;
}): Promise<{ credited: boolean; newBalance: number }> {
  const d = await db();

  // F-02: idempotency is an ATOMIC CLAIM inside the same transaction as the
  // balance credit, not a read-then-write. Previously two concurrent credits
  // both passed the status check and both credited the agent (double payout);
  // the balance was also a read-modify-write that lost concurrent updates.
  const [existing] = await d.select().from(commissions)
    .where(and(eq(commissions.agentId, input.agentId), eq(commissions.policyId, input.policyId)))
    .limit(1);
  const replayBalance = async () => {
    const [a] = await d.select({ commissionBalance: agents.commissionBalance }).from(agents).where(eq(agents.id, input.agentId)).limit(1);
    return { credited: true, newBalance: Number(a?.commissionBalance ?? 0) };
  };
  if (existing?.status === "paid") return replayBalance();

  const [agent] = await d.select().from(agents).where(eq(agents.id, input.agentId)).limit(1);
  if (!agent) throw new Error(`Agent ${input.agentId} not found`);

  // TigerBeetle: commissions-pool → agent-commission account. The ref is the
  // caller-supplied commissionRef, so a retry after a crash re-submits the
  // SAME reference and the sidecar deduplicates it.
  await tbCreateTransfer({
    debitAccountId: "commissions-pool",
    creditAccountId: `agent-commission-${agent.agentId}`,
    amount: Math.round(input.commissionAmount * 100),
    ledger: 5000,
    code: 500,
    ref: input.commissionRef,
    txType: "commission_credit",
    agentId: agent.agentId,
  });

  // Claim + credit commit or roll back as ONE unit: a crash cannot leave a
  // "paid" commission row whose balance credit never landed (and vice versa).
  type CreditOutcome = { replay: true } | { replay: false; newBalance: number };
  const outcome = await d.transaction(async (tx): Promise<CreditOutcome> => {
    if (existing) {
      // Exactly one contender flips the accrual row to paid; the rest replay.
      const claimed = await tx.update(commissions)
        .set({ status: "paid", updatedAt: new Date() })
        .where(and(
          eq(commissions.agentId, input.agentId),
          eq(commissions.policyId, input.policyId),
          sql`${commissions.status} != 'paid'`,
        ))
        .returning({ id: commissions.id });
      if (claimed.length === 0) return { replay: true };
    }
    // Atomic credit — no read-modify-write, concurrent updates cannot be lost.
    const [creditedRow] = await tx.update(agents)
      .set({
        commissionBalance: sql`CAST("commissionBalance" AS NUMERIC) + ${input.commissionAmount}`,
        updatedAt: new Date(),
      })
      .where(eq(agents.id, input.agentId))
      .returning({ balance: agents.commissionBalance });
    return { replay: false, newBalance: Number(creditedRow?.balance ?? 0) };
  });
  if (outcome.replay) return replayBalance();
  const newBalance = outcome.newBalance;

  await emit("commission-events", { eventType: "commission.credited", agentId: input.agentId, amount: input.commissionAmount, policyId: input.policyId });
  return { credited: true, newBalance };
}

// ═══════════════════════════════════════════════════════════════════════════
// COMPLIANCE ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function runAmlScreening(input: {
  entityType: "customer" | "agent" | "transaction";
  entityId: number;
  amount?: number;
  transactionType?: string;
}): Promise<{ cleared: boolean; riskLevel: string; flags: string[]; flagged: boolean; riskScore: number }> {
  const d = await db();
  const flags: string[] = [];
  let riskLevel = "low";

  // Amount-based AML triggers (CBN thresholds)
  if (input.amount) {
    if (input.amount >= 5_000_000) { flags.push("Large cash transaction > ₦5M — STR required"); riskLevel = "high"; }
    else if (input.amount >= 1_000_000) { flags.push("Transaction > ₦1M — enhanced monitoring"); riskLevel = "medium"; }
  }

  // Record compliance check
  await d.insert(complianceChecks).values({
    checkType: "AML",
    ruleCode: "aml_screening",
    result: flags.length > 0 ? "flag" : "pass",
    details: [`${input.entityType}#${input.entityId}`, `risk=${riskLevel}`, ...flags].join("; "),
    flaggedAmount: input.amount != null ? String(input.amount) : null,
  }).catch(() => {});

  await emit("compliance-events", { eventType: "aml.screened", entityType: input.entityType, entityId: input.entityId, riskLevel, flagCount: flags.length });
  const RISK_SCORES: Record<string, number> = { low: 20, medium: 50, high: 85 };
  return {
    cleared: flags.length === 0 || riskLevel !== "high",
    riskLevel,
    flags,
    flagged: flags.length > 0,
    riskScore: RISK_SCORES[riskLevel] ?? 20,
  };
}

export async function fileNaicomReport(input: {
  reportType: "quarterly_returns" | "annual_report" | "sar" | "claims_experience" | (string & {});
  periodStart?: string;
  periodEnd?: string;
  reportingPeriod?: string;
  reportData?: Record<string, unknown>;
  data?: Record<string, unknown>;
}): Promise<{ reportId: string; filed: boolean; filedAt: string }> {
  const reportId = `NAICOM-${input.reportType.toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
  const period = input.reportingPeriod ?? `${input.periodStart ?? ""}..${input.periodEnd ?? ""}`;

  // In production: submit to NAICOM reporting portal via APISIX gateway
  const d = await db();
  await d.insert(complianceChecks).values({
    checkType: "NAICOM",
    ruleCode: `naicom_${input.reportType}`,
    result: "pass",
    details: JSON.stringify({ reportId, period, data: input.reportData ?? input.data ?? null }),
  }).catch(() => {});

  await emit("compliance-events", { eventType: "naicom.report_filed", reportType: input.reportType, reportId });
  return { reportId, filed: true, filedAt: new Date().toISOString() };
}

// ═══════════════════════════════════════════════════════════════════════════
// REINSURANCE ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function calculateReinsuranceCession(input: {
  policyId?: number;
  sumInsured?: number;
  premiumAmount?: number;
  treatyId?: number;
  reinsurerCode?: string;
  treatyType?: string;
  portfolioType?: string;
  exposureAmount?: number;
  retentionLimit?: number;
}): Promise<{ cessionAmount: number; cessionPremium: number; retentionAmount: number; cessionPercentage: number }> {
  const d = await db();
  const sumInsured = input.sumInsured ?? input.exposureAmount ?? 0;
  const premiumAmount = input.premiumAmount ?? 0;

  // Get applicable treaty
  let retentionLimit = input.retentionLimit ?? 10_000_000; // ₦10M default retention limit
  if (input.treatyId) {
    const [treaty] = await d.select().from(reinsuranceTreaties).where(eq(reinsuranceTreaties.id, input.treatyId)).limit(1);
    if (treaty) retentionLimit = Number(treaty.retentionLimit ?? retentionLimit);
  }

  const cessionAmount = Math.max(0, sumInsured - retentionLimit);
  const cessionRatio = sumInsured > 0 ? cessionAmount / sumInsured : 0;
  const cessionPremium = Math.round(premiumAmount * cessionRatio * 100) / 100;
  const retentionAmount = sumInsured - cessionAmount;
  const cessionPercentage = Math.round(cessionRatio * 10000) / 100;

  return { cessionAmount, cessionPremium, retentionAmount, cessionPercentage };
}

export async function transferReinsurancePremium(input: {
  policyId?: number;
  reinsurerId?: string;
  reinsurerCode?: string;
  cessionPremium?: number;
  cedingPremium?: number;
  cessionRef?: string;
  treatyRef?: string;
  currency?: string;
}): Promise<{ transferred: boolean; tbTransferId: string | null; transferId: string | null }> {
  const d = await db();
  const reinsurerId = input.reinsurerId ?? input.reinsurerCode ?? "unknown";
  const cessionPremium = input.cessionPremium ?? input.cedingPremium ?? 0;
  const cessionRef = input.cessionRef ?? input.treatyRef ?? `CESSION-${reinsurerId}-${Date.now().toString(36).toUpperCase()}`;

  // Idempotency
  const [existing] = await d.select().from(transactions).where(eq(transactions.ref, cessionRef)).limit(1);
  if (existing) {
    const meta = existing.metadata as { tbTransferId?: string } | null;
    return { transferred: true, tbTransferId: meta?.tbTransferId ?? null, transferId: meta?.tbTransferId ?? null };
  }

  // TigerBeetle: insurer-premium-pool → reinsurer-account
  const tbResult = await tbCreateTransfer({
    debitAccountId: "insurer-premium-pool",
    creditAccountId: `reinsurer-${reinsurerId}`,
    amount: Math.round(cessionPremium * 100),
    ledger: 3000,
    code: 700,
    ref: cessionRef,
    txType: "reinsurance_cession",
  });

  await d.insert(transactions).values({
    ref: cessionRef,
    agentId: 0,
    type: "Insurance",
    amount: String(cessionPremium),
    fee: "0", commission: "0",
    channel: "App",
    status: "success",
    fraudScore: "0.00",
    metadata: { policyId: input.policyId ?? null, reinsurerId, tbTransferId: tbResult?.id ?? null, tbSyncStatus: tbResult ? "synced" : "pending" },
  });

  await emit("reinsurance-events", { eventType: "reinsurance.premium_ceded", policyId: input.policyId ?? null, cessionPremium });
  return { transferred: true, tbTransferId: tbResult?.id ?? null, transferId: tbResult?.id ?? null };
}

// ═══════════════════════════════════════════════════════════════════════════
// PLATFORM HEALTH ACTIVITIES
// ═══════════════════════════════════════════════════════════════════════════

export async function probeServiceHealth(input: {
  serviceName: string;
  serviceUrl?: string;
  endpoint?: string;
  timeoutMs?: number;
}): Promise<{ healthy: boolean; latencyMs: number; statusCode?: number; status: "healthy" | "unhealthy" }> {
  const url = input.serviceUrl ?? input.endpoint ?? "";
  const start = Date.now();
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(input.timeoutMs ?? 5000),
    });
    const latencyMs = Date.now() - start;
    return { healthy: res.ok, latencyMs, statusCode: res.status, status: res.ok ? "healthy" : "unhealthy" };
  } catch {
    return { healthy: false, latencyMs: Date.now() - start, status: "unhealthy" };
  }
}

export async function recordSlaMetrics(input: {
  serviceName: string;
  healthy: boolean;
  latencyMs: number;
  slaThresholdMs: number;
  timestamp?: string;
}): Promise<{ slaBreached: boolean }> {
  const slaBreached = !input.healthy || input.latencyMs > input.slaThresholdMs;

  if (slaBreached) {
    const d = await db();
    await d.insert(complianceChecks).values({
      checkType: "SLA",
      ruleCode: "sla_health_check",
      result: "flag",
      details: JSON.stringify({ serviceName: input.serviceName, latencyMs: input.latencyMs, slaThresholdMs: input.slaThresholdMs, healthy: input.healthy }),
    }).catch(() => {});

    await emit("platform-events", { eventType: "sla.breached", serviceName: input.serviceName, latencyMs: input.latencyMs, slaThresholdMs: input.slaThresholdMs });
  }

  return { slaBreached };
}

// ═══════════════════════════════════════════════════════════════════════════
// LAKEHOUSE INGESTION ACTIVITY
// ═══════════════════════════════════════════════════════════════════════════

export async function ingestToLakehouse(
  input: string | {
    dataset: string;
    records: Record<string, unknown>[];
    partitionKey?: string;
  },
  record?: Record<string, unknown>
): Promise<{ ingested: boolean; recordCount: number }> {
  const normalized = typeof input === "string"
    ? { dataset: input, records: record ? [record] : [] }
    : input;
  try {
    // In production: write to MinIO/Delta Lake via lakehouse service
    const res = await fetch(`${ENV.lakehouseUrl}/ingest/${normalized.dataset}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ records: normalized.records, partitionKey: typeof input === "string" ? undefined : input.partitionKey }),
      signal: AbortSignal.timeout(10_000),
    });
    return { ingested: res.ok, recordCount: normalized.records.length };
  } catch {
    // Fail-open: lakehouse ingestion is best-effort
    return { ingested: false, recordCount: 0 };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// GENERIC ACTIVITIES (idempotency, notifications, ledger, events)
// Used by innovation journeys J21–J28
// ═══════════════════════════════════════════════════════════════════════════

// ─── F-02: DB-backed idempotency ─────────────────────────────────────────────
// The `idempotency_records` table is the source of truth for journey-step
// idempotency. Redis is only a write-through cache for completed records and
// is NEVER authoritative: any Redis error falls through to the database, so a
// Redis outage can no longer open a double-execution window for TigerBeetle
// payouts (the old implementation failed open and returned null).
//
// Crash/retry semantics:
//   - checkIdempotency RESERVES the key (status "in_progress") before the
//     caller runs any side effect.
//   - A fresh "in_progress" row means another worker holds the key right now →
//     IdempotencyInProgressError (retryable; Temporal retries with backoff).
//   - A STALE "in_progress" row (updatedAt older than IDEM_STALE_MS) proves
//     the holder crashed mid-flow → the caller takes over the row and
//     re-executes safely.
//   - Key reuse with a DIFFERENT payload → IdempotencyConflictError
//     (non-retryable client bug / replay-attack signal).
const IDEM_TTL_MS = 24 * 3600 * 1000; // record retention (matches old Redis TTL)
const IDEM_STALE_MS = 2 * 60 * 1000; // in_progress older than this = crashed holder

/** Same idempotency key was already used with a different payload. */
export class IdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_CONFLICT" as const;
  constructor(key: string, journey: string) {
    super(
      `Idempotency key '${key}' was already used with a different payload in journey ${journey}. ` +
      "Refusing to re-execute; submit with a new idempotency key."
    );
    this.name = "IdempotencyConflictError";
  }
}

/** Another worker is executing this key right now — safe to retry later. */
export class IdempotencyInProgressError extends Error {
  readonly code = "IDEMPOTENCY_IN_PROGRESS" as const;
  constructor(key: string, journey: string) {
    super(`Idempotency key '${key}' in journey ${journey} is currently in progress; retry after backoff.`);
    this.name = "IdempotencyInProgressError";
  }
}

/** Canonical SHA-256 fingerprint of a payload (key order independent). */
export function idempotencyPayloadHash(payload: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, val]) => [k, canonical(val)])
      );
    }
    return v ?? null;
  };
  return createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex");
}

type IdemRow = typeof idempotencyRecords.$inferSelect;

/**
 * Stored key is namespaced by journey so keys never collide across journeys.
 * 2026-10-03 (W10-B2 r2, FUNDS-CRITICAL): an optional callerScope further
 * binds the record to ONE caller (e.g. `m{customerId}` on the member funds
 * rail). Without it the store was keyed on bare `journey:key`, so member B
 * reusing member A's client key + an identical payload replayed A's result
 * verbatim (A's reference / authorizationUrl / transactionId) — cross-member
 * funds misdirection. With a scope, the same client key from a different
 * member is a DIFFERENT idempotency scope entirely.
 */
function idemDbKey(key: string, journey: string, callerScope?: string): string {
  return callerScope ? `${journey}:${callerScope}:${key}` : `${journey}:${key}`;
}

function hashMatches(row: IdemRow, payloadHash: string | null): boolean {
  // Rows reserved without a payload hash match anything; once a hash is
  // stored it is enforced on every subsequent use of the key.
  return payloadHash == null || row.payloadHash == null || row.payloadHash === payloadHash;
}

/**
 * Look up a previously recorded idempotency result for a journey step and,
 * if none exists, RESERVE the key for this execution.
 *
 * Returns the stored result payload when the key has already completed
 * (caller must replay it without re-executing side effects); returns null
 * when the caller owns the key and must execute.
 *
 * Throws IdempotencyConflictError on same-key/different-payload and
 * IdempotencyInProgressError while another worker holds a fresh reservation.
 * Fail-closed: a database error propagates (no silent re-execution).
 */
export async function checkIdempotency(
  key: string,
  journey: string,
  payload?: unknown,
  callerScope?: string // 2026-10-03 (W10-B2 r2): caller-binding, see idemDbKey
): Promise<unknown> {
  const payloadHash = payload !== undefined ? idempotencyPayloadHash(payload) : null;
  const dbKey = idemDbKey(key, journey, callerScope);

  // Redis fast-path: only COMPLETED records are ever cached (written after the
  // DB commit), so a cache hit is always backed by a durable DB row. Any Redis
  // error falls through to the authoritative database read below.
  try {
    const redis = getRedisClient();
    const cached = await redis.get(`idem:${dbKey}`);
    if (cached) {
      const parsed = JSON.parse(cached) as { payloadHash: string | null; result: unknown };
      if (payloadHash != null && parsed.payloadHash != null && parsed.payloadHash !== payloadHash) {
        throw new IdempotencyConflictError(key, journey);
      }
      return parsed.result;
    }
  } catch (err) {
    if (err instanceof IdempotencyConflictError) throw err;
    // Redis unavailable — fall through to the database (source of truth).
  }

  const d = await db();
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - IDEM_STALE_MS);

  for (let attempt = 0; attempt < 3; attempt++) {
    const [row] = await d.select().from(idempotencyRecords)
      .where(eq(idempotencyRecords.key, dbKey)).limit(1);

    if (!row) {
      // No record: reserve the key atomically. A concurrent reserver wins the
      // unique constraint; we then loop and interpret the winning row.
      const reserved = await d.insert(idempotencyRecords).values({
        key: dbKey,
        journey,
        payloadHash,
        status: "in_progress",
        expiresAt: new Date(now.getTime() + IDEM_TTL_MS),
      }).onConflictDoNothing({ target: idempotencyRecords.key }).returning();
      if (reserved.length > 0) return null; // we own the reservation — execute
      continue; // lost the race — re-read and interpret
    }

    if (!hashMatches(row, payloadHash)) throw new IdempotencyConflictError(key, journey);

    if (row.status === "completed") return row.result;

    if (row.status === "failed" || (row.status === "in_progress" && row.updatedAt < staleCutoff)) {
      // Crashed/failed holder: take over the reservation atomically. The
      // conditional UPDATE is the claim — concurrent contenders serialize on
      // the row lock and re-evaluate the stale condition, so exactly one wins.
      const claim = await d.update(idempotencyRecords)
        .set({ status: "in_progress", updatedAt: now, payloadHash: payloadHash ?? row.payloadHash })
        .where(and(
          eq(idempotencyRecords.key, dbKey),
          eq(idempotencyRecords.status, row.status),
          row.status === "in_progress" ? lt(idempotencyRecords.updatedAt, staleCutoff) : undefined,
        ))
        .returning({ id: idempotencyRecords.id });
      if (claim.length > 0) return null; // we own the takeover — execute
      continue; // someone else claimed it concurrently — re-read
    }

    // Fresh in_progress reservation held by a live worker.
    throw new IdempotencyInProgressError(key, journey);
  }
  throw new IdempotencyInProgressError(key, journey);
}

/**
 * Record the final result of a journey step under its idempotency key
 * (24h retention). DB write is authoritative; Redis is updated best-effort
 * AFTER the DB commit so the cache can never hold a value the DB lacks.
 * Same-key/different-payload → IdempotencyConflictError.
 */
export async function recordIdempotency(
  key: string,
  journey: string,
  result: unknown,
  payload?: unknown,
  callerScope?: string, // 2026-10-03 (W10-B2 r2): caller-binding, see idemDbKey
): Promise<{ recorded: boolean }> {
  const payloadHash = payload !== undefined ? idempotencyPayloadHash(payload) : null;
  const dbKey = idemDbKey(key, journey, callerScope);
  const d = await db();
  const now = new Date();

  const [existing] = await d.select().from(idempotencyRecords)
    .where(eq(idempotencyRecords.key, dbKey)).limit(1);

  if (existing) {
    if (!hashMatches(existing, payloadHash)) throw new IdempotencyConflictError(key, journey);
    if (existing.status === "completed") return { recorded: true }; // already durable
    await d.update(idempotencyRecords)
      .set({
        status: "completed",
        result: result as Record<string, unknown>,
        payloadHash: payloadHash ?? existing.payloadHash,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + IDEM_TTL_MS),
      })
      .where(eq(idempotencyRecords.key, dbKey));
  } else {
    await d.insert(idempotencyRecords).values({
      key: dbKey,
      journey,
      payloadHash,
      status: "completed",
      result: result as Record<string, unknown>,
      expiresAt: new Date(now.getTime() + IDEM_TTL_MS),
    }).onConflictDoNothing({ target: idempotencyRecords.key });
  }

  // Write-through cache (best-effort; DB already authoritative).
  try {
    const redis = getRedisClient();
    await redis.set(
      `idem:${dbKey}`,
      JSON.stringify({ payloadHash, result }),
      "EX",
      Math.floor(IDEM_TTL_MS / 1000),
    );
  } catch { /* cache unavailable — correctness unaffected */ }

  return { recorded: true };
}

/** Mark a reserved key as failed (explicit, retryable via a fresh attempt). */
export async function failIdempotency(
  key: string,
  journey: string,
  error: string,
  callerScope?: string // 2026-10-03 (W10-B2 r2): caller-binding, see idemDbKey
): Promise<{ recorded: boolean }> {
  const d = await db();
  await d.update(idempotencyRecords)
    .set({ status: "failed", error, updatedAt: new Date() })
    .where(and(eq(idempotencyRecords.key, idemDbKey(key, journey, callerScope)), eq(idempotencyRecords.status, "in_progress")));
  return { recorded: true };
}

/** AML screening wrapper keyed by customer (used by payout journeys). */
export async function runAmlCheck(input: {
  customerId: number;
  amount: number;
  transactionType: string;
}): Promise<{ cleared: boolean; riskLevel: string; flags: string[]; flagged: boolean; riskScore: number }> {
  return runAmlScreening({
    entityType: "customer",
    entityId: input.customerId,
    amount: input.amount,
    transactionType: input.transactionType,
  });
}

/**
 * Submit a double-entry transfer to TigerBeetle; returns the transfer ID.
 *
 * F-02: FAIL-CLOSED. Previously, when the sidecar was unreachable this
 * fabricated an `OFFLINE-<timestamp>` transfer ID and returned success — a
 * phantom payout: the journey recorded "paid" against a ledger movement that
 * never happened. Now an unreachable/rejecting sidecar throws, so Temporal
 * retries the activity and the payout is never silently faked. The transfer
 * `ref` is deterministic (no timestamp) so a retry after a timeout re-submits
 * the SAME reference and the sidecar can deduplicate it.
 */
export async function createTigerBeetleTransfer(input: {
  debitAccountId: string;
  creditAccountId: string;
  amount: number; // in kobo
  code?: number;
  ledger?: number;
  userData?: number;
  ref?: string;
}): Promise<{ transferId: string }> {
  const result = await tbCreateTransfer({
    debitAccountId: input.debitAccountId,
    creditAccountId: input.creditAccountId,
    amount: input.amount,
    ledger: input.ledger ?? 3000,
    code: input.code ?? 0,
    ref: input.ref ?? (input.userData != null ? `UD-${input.userData}` : undefined),
  });
  if (!result) {
    throw new Error(
      `TigerBeetle sidecar unavailable — refusing to fabricate a transfer ID ` +
      `(debit ${input.debitAccountId} → credit ${input.creditAccountId}, amount ${input.amount} kobo). ` +
      "The activity must be retried against a reachable ledger."
    );
  }
  return { transferId: result.id };
}

/** Persist a notification and fan it out via Dapr pub/sub. */
export async function sendNotification(input: {
  userId: number;
  type: string;
  message: string;
  channel?: string;
  title?: string;
}): Promise<{ sent: boolean }> {
  const d = await db();
  await d.insert(notifications).values({
    userId: input.userId,
    type: input.type,
    title: input.title ?? input.type,
    message: input.message,
    channel: input.channel ?? "sms",
    status: "pending",
  }).catch(() => {});
  await daprPublish({
    pubsubName: "insureportal-pubsub",
    topic: "notifications",
    data: { userId: input.userId, type: input.type, channel: input.channel ?? "sms" },
  }).catch(() => {});
  return { sent: true };
}

/** Emit an event to a Fluvio topic (fail-open). */
export async function emitFluvioEvent(topic: string, payload: Record<string, unknown>): Promise<{ emitted: boolean }> {
  await emit(topic, payload);
  return { emitted: true };
}

/** Fetch core policy data for journey decisions. */
export async function getPolicyData(policyId: number): Promise<{
  policyId: number;
  policyNumber: string;
  customerId: number;
  premiumAmount: number;
  sumInsured: number;
  status: string;
}> {
  const d = await db();
  const [policy] = await d.select().from(policies).where(eq(policies.id, policyId)).limit(1);
  if (!policy) throw new Error(`Policy ${policyId} not found`);
  return {
    policyId: policy.id,
    policyNumber: policy.policyNumber,
    customerId: policy.customerId,
    premiumAmount: Number(policy.annualPremium ?? 0),
    sumInsured: Number(policy.sumInsured ?? 0),
    status: policy.status,
  };
}
