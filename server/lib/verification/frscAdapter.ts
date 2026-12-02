import { createHash } from "crypto";
export interface FrscVerifyInput { vin: string; plateNumber?: string; }
export interface FrscVerifyResult { status: "verified" | "failed" | "post_issue_review" | "unavailable" | "rate_limited"; providerRef: string | null; vehicleDetails: Record<string, unknown> | null; reason: string | null; }
function getConfig() { const baseUrl = process.env.FRSC_API_URL; const apiKey = process.env.FRSC_API_KEY; if (!baseUrl || !apiKey) throw new Error("FRSC adapter unavailable: FRSC_API_URL and/or FRSC_API_KEY not configured (2026-12-02 W19)"); return { baseUrl, apiKey, timeoutMs: 600 }; }
let circuitOpen = false, circuitOpenedAt = 0; const CIRCUIT_RESET_MS = 30_000;
function checkCircuit(): string | null { if (circuitOpen) { if (Date.now() - circuitOpenedAt > CIRCUIT_RESET_MS) { circuitOpen = false; return null; } return "FRSC circuit breaker OPEN — routing to post-issue review (2026-12-02 W19)"; } return null; }
function openCircuit() { circuitOpen = true; circuitOpenedAt = Date.now(); }
export function resetFrscCircuit() { circuitOpen = false; circuitOpenedAt = 0; }
export async function verifyVehicle(input: FrscVerifyInput): Promise<FrscVerifyResult> {
  let config; try { config = getConfig(); } catch (err) { return { status: "unavailable", providerRef: null, vehicleDetails: null, reason: err instanceof Error ? err.message : "FRSC unconfigured" }; }
  const circuitReason = checkCircuit();
  if (circuitReason) return { status: "post_issue_review", providerRef: `frsc-circuit-${Date.now()}`, vehicleDetails: null, reason: `${circuitReason} per spec principle 5 (2026-12-02 W19)` };
  const subjectRefHash = createHash("sha256").update(input.vin).digest("hex");
  try {
    const res = await fetch(`${config.baseUrl}/verify`, { method: "POST", headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.apiKey}` }, body: JSON.stringify({ vin: input.vin, plateNumber: input.plateNumber }), signal: AbortSignal.timeout(config.timeoutMs) });
    if (res.status === 429) return { status: "rate_limited", providerRef: null, vehicleDetails: null, reason: "FRSC rate limit" };
    if (!res.ok) { openCircuit(); return { status: "post_issue_review", providerRef: `frsc-err-${res.status}-${Date.now()}`, vehicleDetails: null, reason: `FRSC HTTP ${res.status} — routed to post-issue review per spec principle 5 (2026-12-02 W19)` }; }
    const data = await res.json() as { verified?: boolean; reference?: string; make?: string; model?: string; year?: number; color?: string; registrationDate?: string; ownershipStatus?: string };
    if (data.verified === true) return { status: "verified", providerRef: data.reference ?? `frsc-${subjectRefHash.slice(0,16)}`, vehicleDetails: { make: data.make, model: data.model, year: data.year, color: data.color, registrationDate: data.registrationDate, ownershipStatus: data.ownershipStatus }, reason: null };
    return { status: "failed", providerRef: data.reference ?? null, vehicleDetails: null, reason: "Vehicle record not found or VIN invalid" };
  } catch (err) { openCircuit(); return { status: "post_issue_review", providerRef: `frsc-timeout-${Date.now()}`, vehicleDetails: null, reason: `FRSC unreachable: ${err instanceof Error ? err.message : String(err)} — routed to post-issue review per spec principle 5 (2026-12-02 W19)` }; }
}
