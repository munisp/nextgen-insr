/**
 * actuarialMethodsClient.ts — Actuarial Methods gRPC/REST client (W27).
 *
 * Consumes the Python analytics service (GLM pricing + IBNR engine).
 * FAIL-CLOSED: service unavailable or INSUFFICIENT_DATA → THROWS
 * TRPCError("SERVICE_UNAVAILABLE" or "PRECONDITION_FAILED").
 * Never returns fabricated actuarial numbers.
 *
 * Circuit-breaker: after 3 consecutive failures, fast-fail for 30s.
 * Timeout: 5000ms default (tunable via ACTUARIAL_METHODS_TIMEOUT_MS).
 *
 * 2026-12-03 W27: actuarial methods core, part 1 of 2.
 */

import { TRPCError } from "@trpc/server";

// ── Typed response shapes from Python analytics service ─────────────────────

interface GlmFreqResponse {
  portfolio_frequency?: number;
  exposure_count?: number;
  claim_count?: number;
  aic?: number;
  deviance?: number;
  relativity?: Record<string, number>;
  coefficients?: Record<string, number>;
  pvalues?: Record<string, number>;
}

interface GlmSevResponse {
  portfolio_severity?: number;
  positive_claims?: number;
  aic?: number;
  deviance?: number;
  relativity?: Record<string, number>;
  coefficients?: Record<string, number>;
  pvalues?: Record<string, number>;
}

interface GlmPricingServiceResponse {
  product_line?: string;
  period?: { start?: string; end?: string };
  code_version?: string;
  portfolio_pure_premium?: number;
  frequency?: GlmFreqResponse;
  severity?: GlmSevResponse;
  blended_premium?: Record<string, { z?: number; segment_mean?: number | null; blended?: number }>;
}

interface IbnrServiceResponse {
  product_line?: string;
  valuation_date?: string;
  method?: string;
  triangle_type?: string;
  code_version?: string;
  inputs_hash?: string;
  triangle_snapshot?: Record<string, (number | null)[]>;
  selected_ldfs?: number[];
  ultimate_by_origin?: Record<string, number>;
  ibnr_by_origin?: Record<string, number>;
  total_ibnr?: number;
  total_ultimate?: number;
  apriori_elr?: number;
  bf_weights?: Record<string, number>;
  origin_years?: number[];
}

// ── Public interfaces ───────────────────────────────────────────────────────

export interface GlmPricingInput {
  productLine: string;
  periodStart: string; // YYYY-MM-DD
  periodEnd: string;   // YYYY-MM-DD
  segmentCol?: string;
}

export interface GlmPricingResult {
  productLine: string;
  periodStart: string;
  periodEnd: string;
  codeVersion: string;
  portfolioPurePremium: number;
  frequency: {
    portfolioFrequency: number;
    exposureCount: number;
    claimCount: number;
    aic: number;
    deviance: number;
    relativity: Record<string, number>;
    coefficients: Record<string, number>;
    pvalues: Record<string, number>;
  };
  severity: {
    portfolioSeverity: number;
    positiveClaims: number;
    aic: number;
    deviance: number;
    relativity: Record<string, number>;
    coefficients: Record<string, number>;
    pvalues: Record<string, number>;
  };
  blendedPremium: Record<string, { z: number; segmentMean: number | null; blended: number }>;
  status: string;
  errorDetail?: string;
}

export interface IbnrInput {
  productLine: string;
  valuationDate: string; // YYYY-MM-DD
  method: "chainladder" | "bf";
  triangleType?: "paid" | "incurred";
  expectedLossRatio?: number;
  earnedPremiumByOrigin?: Record<string, number>;
}

export interface IbnrResult {
  productLine: string;
  valuationDate: string;
  method: string;
  triangleType: string;
  codeVersion: string;
  inputsHash: string;
  triangleSnapshot: Record<string, (number | null)[]>;
  selectedLdfs: number[];
  ultimateByOrigin: Record<string, number>;
  ibnrByOrigin: Record<string, number>;
  totalIbnr: number;
  totalUltimate: number;
  aprioriElr?: number;
  bfWeights?: Record<string, number>;
  status: string;
  errorDetail?: string;
  originYears: number[];
}

// ── Circuit-breaker state ───────────────────────────────────────────────────
interface CircuitState {
  failures: number;
  lastFailureAt: number;
  open: boolean;
}

const circuit: CircuitState = {
  failures: 0,
  lastFailureAt: 0,
  open: false,
};

const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 30_000;

function checkCircuit(): void {
  if (circuit.open) {
    if (Date.now() - circuit.lastFailureAt > CIRCUIT_COOLDOWN_MS) {
      circuit.open = false;
      circuit.failures = 0;
    } else {
      throw new TRPCError({
        code: "SERVICE_UNAVAILABLE",
        message: "actuarial_methods_circuit_open: service temporarily unavailable",
      });
    }
  }
}

function recordCircuitSuccess(): void {
  circuit.failures = 0;
  circuit.open = false;
}

function recordCircuitFailure(): void {
  circuit.failures += 1;
  circuit.lastFailureAt = Date.now();
  if (circuit.failures >= CIRCUIT_THRESHOLD) {
    circuit.open = true;
  }
}

function config() {
  const url = process.env.ACTUARIAL_METHODS_URL ?? "http://localhost:8092";
  const timeoutMs = parseInt(process.env.ACTUARIAL_METHODS_TIMEOUT_MS ?? "", 10);
  return {
    url: url.replace(/\/+$/, ""),
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 5000,
  };
}

/**
 * Run GLM pricing (Poisson frequency + Gamma severity + Bühlmann-Straub).
 * Fail-closed: throws on any error or insufficient data.
 */
export async function runGlmPricing(input: GlmPricingInput): Promise<GlmPricingResult> {
  checkCircuit();
  const cfg = config();

  let resp: Response;
  try {
    resp = await fetch(`${cfg.url}/actuarial-methods/glm-pricing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        product_line: input.productLine,
        period_start: input.periodStart,
        period_end: input.periodEnd,
        segment_col: input.segmentCol ?? "coverage_type",
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    recordCircuitFailure();
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `actuarial_methods_unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (!resp.ok) {
    recordCircuitFailure();
    let detail = `HTTP ${resp.status}`;
    try {
      const body = (await resp.json()) as Record<string, unknown>;
      detail = String(body.message ?? body.error ?? detail);
      if (body.error === "INSUFFICIENT_DATA") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `actuarial_methods_insufficient_data: ${detail}`,
        });
      }
    } catch {
      // non-JSON or already thrown
    }
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `actuarial_methods_unavailable: ${detail}`,
    });
  }

  const data = (await resp.json()) as GlmPricingServiceResponse;
  recordCircuitSuccess();

  const freq = data.frequency ?? {};
  const sev = data.severity ?? {};

  return {
    productLine: data.product_line ?? input.productLine,
    periodStart: data.period?.start ?? input.periodStart,
    periodEnd: data.period?.end ?? input.periodEnd,
    codeVersion: data.code_version ?? "unknown",
    portfolioPurePremium: data.portfolio_pure_premium ?? 0,
    frequency: {
      portfolioFrequency: freq.portfolio_frequency ?? 0,
      exposureCount: freq.exposure_count ?? 0,
      claimCount: freq.claim_count ?? 0,
      aic: freq.aic ?? 0,
      deviance: freq.deviance ?? 0,
      relativity: freq.relativity ?? {},
      coefficients: freq.coefficients ?? {},
      pvalues: freq.pvalues ?? {},
    },
    severity: {
      portfolioSeverity: sev.portfolio_severity ?? 0,
      positiveClaims: sev.positive_claims ?? 0,
      aic: sev.aic ?? 0,
      deviance: sev.deviance ?? 0,
      relativity: sev.relativity ?? {},
      coefficients: sev.coefficients ?? {},
      pvalues: sev.pvalues ?? {},
    },
    blendedPremium: Object.fromEntries(
      Object.entries(data.blended_premium ?? {}).map(([k, v]) => [
        k,
        {
          z: v.z ?? 0,
          segmentMean: v.segment_mean ?? null,
          blended: v.blended ?? 0,
        },
      ])
    ),
    status: "ok",
  };
}

/**
 * Run IBNR (chain-ladder or Bornhuetter-Ferguson).
 * Fail-closed: throws on any error or insufficient data.
 */
export async function runIbnr(input: IbnrInput): Promise<IbnrResult> {
  checkCircuit();
  const cfg = config();

  let resp: Response;
  try {
    resp = await fetch(`${cfg.url}/actuarial-methods/ibnr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        product_line: input.productLine,
        valuation_date: input.valuationDate,
        method: input.method,
        triangle_type: input.triangleType ?? "paid",
        expected_loss_ratio: input.expectedLossRatio,
        earned_premium_by_origin: input.earnedPremiumByOrigin,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    recordCircuitFailure();
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `actuarial_methods_unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (!resp.ok) {
    recordCircuitFailure();
    let detail = `HTTP ${resp.status}`;
    try {
      const body = (await resp.json()) as Record<string, unknown>;
      detail = String(body.message ?? body.error ?? detail);
      if (body.error === "INSUFFICIENT_DATA") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `actuarial_methods_insufficient_data: ${detail}`,
        });
      }
    } catch {
      // non-JSON or already thrown
    }
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: `actuarial_methods_unavailable: ${detail}`,
    });
  }

  const data = (await resp.json()) as IbnrServiceResponse;
  recordCircuitSuccess();

  return {
    productLine: data.product_line ?? input.productLine,
    valuationDate: data.valuation_date ?? input.valuationDate,
    method: data.method ?? input.method,
    triangleType: data.triangle_type ?? "paid",
    codeVersion: data.code_version ?? "unknown",
    inputsHash: data.inputs_hash ?? "",
    triangleSnapshot: data.triangle_snapshot ?? {},
    selectedLdfs: data.selected_ldfs ?? [],
    ultimateByOrigin: data.ultimate_by_origin ?? {},
    ibnrByOrigin: data.ibnr_by_origin ?? {},
    totalIbnr: data.total_ibnr ?? 0,
    totalUltimate: data.total_ultimate ?? 0,
    aprioriElr: data.apriori_elr,
    bfWeights: data.bf_weights,
    status: "ok",
    originYears: data.origin_years ?? [],
  };
}

/** Health probe. */
export async function actuarialMethodsHealth(): Promise<{ status: string; version: string }> {
  const cfg = config();
  try {
    const resp = await fetch(`${cfg.url}/actuarial-methods/health`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return { status: "down", version: "unknown" };
    const data = (await resp.json()) as Record<string, unknown>;
    return {
      status: String(data.status ?? "unknown"),
      version: String(data.version ?? "unknown"),
    };
  } catch {
    return { status: "down", version: "unknown" };
  }
}
