import { createHash } from "crypto";
export interface BvnVerifyInput { bvn: string; firstName: string; lastName: string; dateOfBirth: string; }
export interface BvnVerifyResult { status: "verified" | "failed" | "post_issue_review" | "unavailable" | "rate_limited"; providerRef: string | null; nameMatchScore: number | null; reason: string | null; }
function getConfig() { const baseUrl = process.env.NIBSS_BVN_API_URL; const apiKey = process.env.NIBSS_BVN_API_KEY; if (!baseUrl || !apiKey) throw new Error("NIBSS BVN adapter unavailable: NIBSS_BVN_API_URL and/or NIBSS_BVN_API_KEY not configured (2026-12-02 W19)"); return { baseUrl, apiKey, timeoutMs: 600 }; }
let circuitOpen = false, circuitOpenedAt = 0; const CIRCUIT_RESET_MS = 30_000;
function checkCircuit(): string | null { if (circuitOpen) { if (Date.now() - circuitOpenedAt > CIRCUIT_RESET_MS) { circuitOpen = false; return null; } return "NIBSS BVN circuit breaker OPEN — routing to post-issue review (2026-12-02 W19)"; } return null; }
function openCircuit() { circuitOpen = true; circuitOpenedAt = Date.now(); }
export function resetBvnCircuit() { circuitOpen = false; circuitOpenedAt = 0; }
export async function verifyBvn(input: BvnVerifyInput): Promise<BvnVerifyResult> {
  let config; try { config = getConfig(); } catch (err) { return { status: "unavailable", providerRef: null, nameMatchScore: null, reason: err instanceof Error ? err.message : "NIBSS BVN unconfigured" }; }
  const circuitReason = checkCircuit();
  if (circuitReason) return { status: "post_issue_review", providerRef: `nibss-circuit-${Date.now()}`, nameMatchScore: null, reason: `${circuitReason} per spec principle 5 (2026-12-02 W19)` };
  const subjectRefHash = createHash("sha256").update(input.bvn).digest("hex");
  try {
    const res = await fetch(`${config.baseUrl}/validate`, { method: "POST", headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.apiKey}` }, body: JSON.stringify({ bvn: input.bvn, firstName: input.firstName, lastName: input.lastName, dateOfBirth: input.dateOfBirth }), signal: AbortSignal.timeout(config.timeoutMs) });
    if (res.status === 429) return { status: "rate_limited", providerRef: null, nameMatchScore: null, reason: "NIBSS rate limit" };
    if (!res.ok) { openCircuit(); return { status: "post_issue_review", providerRef: `nibss-err-${res.status}-${Date.now()}`, nameMatchScore: null, reason: `NIBSS HTTP ${res.status} — routed to post-issue review per spec principle 5 (2026-12-02 W19)` }; }
    const data = await res.json() as { verified?: boolean; nameMatchScore?: number; reference?: string };
    if (data.verified === true) return { status: "verified", providerRef: data.reference ?? `nibss-${subjectRefHash.slice(0,16)}`, nameMatchScore: data.nameMatchScore ?? null, reason: null };
    return { status: "failed", providerRef: data.reference ?? null, nameMatchScore: data.nameMatchScore ?? null, reason: "BVN validation failed — name/DOB mismatch" };
  } catch (err) { openCircuit(); return { status: "post_issue_review", providerRef: `nibss-timeout-${Date.now()}`, nameMatchScore: null, reason: `NIBSS unreachable: ${err instanceof Error ? err.message : String(err)} — routed to post-issue review per spec principle 5 (2026-12-02 W19)` }; }
}
