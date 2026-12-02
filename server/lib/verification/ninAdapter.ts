import { createHash } from "crypto";
export interface NinVerifyInput { nin: string; firstName: string; lastName: string; }
export interface NinVerifyResult { status: "verified" | "failed" | "post_issue_review" | "unavailable" | "rate_limited"; providerRef: string | null; nameMatchScore: number | null; reason: string | null; }
function getConfig() { const baseUrl = process.env.NIMC_API_URL; const apiKey = process.env.NIMC_API_KEY; if (!baseUrl || !apiKey) throw new Error("NIMC adapter unavailable: NIMC_API_URL and/or NIMC_API_KEY not configured (2026-12-02 W19)"); return { baseUrl, apiKey, timeoutMs: 600 }; }
let circuitOpen = false, circuitOpenedAt = 0; const CIRCUIT_RESET_MS = 30_000;
function checkCircuit(): string | null { if (circuitOpen) { if (Date.now() - circuitOpenedAt > CIRCUIT_RESET_MS) { circuitOpen = false; return null; } return "NIMC circuit breaker OPEN — routing to post-issue review (2026-12-02 W19)"; } return null; }
function openCircuit() { circuitOpen = true; circuitOpenedAt = Date.now(); }
export function resetNinCircuit() { circuitOpen = false; circuitOpenedAt = 0; }
export async function verifyNin(input: NinVerifyInput): Promise<NinVerifyResult> {
  let config; try { config = getConfig(); } catch (err) { return { status: "unavailable", providerRef: null, nameMatchScore: null, reason: err instanceof Error ? err.message : "NIMC unconfigured" }; }
  const circuitReason = checkCircuit();
  if (circuitReason) return { status: "post_issue_review", providerRef: `nimc-circuit-${Date.now()}`, nameMatchScore: null, reason: `${circuitReason} per spec principle 5 (2026-12-02 W19)` };
  const subjectRefHash = createHash("sha256").update(input.nin).digest("hex");
  try {
    const res = await fetch(`${config.baseUrl}/verify`, { method: "POST", headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.apiKey}` }, body: JSON.stringify({ nin: input.nin, firstName: input.firstName, lastName: input.lastName }), signal: AbortSignal.timeout(config.timeoutMs) });
    if (res.status === 429) return { status: "rate_limited", providerRef: null, nameMatchScore: null, reason: "NIMC rate limit" };
    if (!res.ok) { openCircuit(); return { status: "post_issue_review", providerRef: `nimc-err-${res.status}-${Date.now()}`, nameMatchScore: null, reason: `NIMC HTTP ${res.status} — routed to post-issue review per spec principle 5 (2026-12-02 W19)` }; }
    const data = await res.json() as { verified?: boolean; nameMatchScore?: number; reference?: string };
    if (data.verified === true) return { status: "verified", providerRef: data.reference ?? `nimc-${subjectRefHash.slice(0,16)}`, nameMatchScore: data.nameMatchScore ?? null, reason: null };
    return { status: "failed", providerRef: data.reference ?? null, nameMatchScore: data.nameMatchScore ?? null, reason: "Name mismatch or invalid NIN" };
  } catch (err) { openCircuit(); return { status: "post_issue_review", providerRef: `nimc-timeout-${Date.now()}`, nameMatchScore: null, reason: `NIMC unreachable: ${err instanceof Error ? err.message : String(err)} — routed to post-issue review per spec principle 5 (2026-12-02 W19)` }; }
}
