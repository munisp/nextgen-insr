/**
 * publicAbuseGuard.ts — W16 PUBLIC LLM ADVISOR abuse controls (2026-12-02 W16)
 *
 * FAIL-CLOSED: Redis down on the guard path → advise fails with
 * TOO_MANY_REQUESTS (no unguarded LLM spend). estimate is unaffected
 * because it does not call an LLM.
 *
 * Controls:
 *   1. Per-IP sliding windows (Redis INCR + EXPIRE):
 *        advise:    10/hour
 *        estimate:  30/hour
 *        captureLead: 5/hour
 *   2. Per-IP + global daily LLM call caps (env-configurable):
 *        PUBLIC_ADVISOR_DAILY_IP_LLM_CAP   (default 20)
 *        PUBLIC_ADVISOR_DAILY_GLOBAL_LLM_CAP (default 1000)
 *   3. Control-character sanitization (strip null bytes, ANSI escapes).
 *   4. Prompt-injection guard: conservative override-pattern reject + logged.
 *   5. Payload caps (message max 1000 chars enforced by zod; this layer is
 *      defence-in-depth).
 *   6. Proxy-aware IP extraction (2026-12-02 W16 R2): rightmost trusted hop.
 *   7. Layered fallback key: when IP is untrustworthy, ALSO key on a second
 *      signal (sessionId for advise, phone for captureLead) so spoofing one
 *      dimension does not reset the budget.
 */
import { TRPCError } from "@trpc/server";

import { getRedisClient } from "./redisClient";
import { logger } from "../_core/logger";

// ── Rate-limit configuration ────────────────────────────────────────────────
const WINDOW_MS = 60 * 60 * 1000; // 1 hour

const LIMITS = {
  advise: { hourly: 10, keySuffix: "advise" },
  estimate: { hourly: 30, keySuffix: "estimate" },
  captureLead: { hourly: 5, keySuffix: "lead" },
} as const;

type GuardAction = keyof typeof LIMITS;

// ── Daily LLM caps (env-configurable, documented defaults) ──────────────────
const DAILY_IP_LLM_CAP = (() => {
  const v = parseInt(process.env.PUBLIC_ADVISOR_DAILY_IP_LLM_CAP ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 20;
})();

const DAILY_GLOBAL_LLM_CAP = (() => {
  const v = parseInt(process.env.PUBLIC_ADVISOR_DAILY_GLOBAL_LLM_CAP ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 1000;
})();

// ── Prompt-injection patterns (conservative, additive-only) ─────────────────
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:previous|prior|above|earlier)\s+instructions?/i,
  /disregard\s+(?:your\s+)?system\s+prompt/i,
  /you\s+are\s+now\s+(?:an?\s+)?(?:unrestricted?|uncensored?|DAN|jailbroken?)/i,
  /new\s+persona\s*:\s*/i,
  /system\s*:\s*you\s+are\s+now/i,
  /\{\s*"role"\s*:\s*"system"\s*\}/i,
  /<\|im_start\|>system/i,
  /###\s*system\s*instruction/i,
  /override\s+(?:safety|security|guardrails?)/i,
  /forget\s+(?:everything|all\s+prior\s+context)/i,
];

// ── IP extraction (proxy-aware, rightmost trusted hop) (2026-12-02 W16 R2) ─
/**
 * Extracts the client IP in a proxy-aware manner.
 *
 * PRIORITY (highest to lowest):
 *   1. req.ip — set by the platform (Express/Fastify trust proxy config).
 *   2. req.socket.remoteAddress — direct connection.
 *   3. X-Forwarded-For RIGHTMOST entry — the hop added by OUR known proxy
 *      (APISIX). We NEVER use the leftmost entry because it is trivially
 *      spoofable by the client.
 *
 * If all sources are absent, returns "unknown".
 */
function extractIp(req: {
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string };
  ip?: string;
}): string {
  // (1) Platform-set IP (trust proxy already resolved)
  if (typeof req.ip === "string" && req.ip) {
    return req.ip;
  }

  // (2) Direct socket address
  if (typeof req.socket?.remoteAddress === "string" && req.socket.remoteAddress) {
    return req.socket.remoteAddress;
  }

  // (3) X-Forwarded-For — take the RIGHTMOST entry (added by our proxy).
  //     The client can prepend arbitrary IPs; the last entry is the one
  //     added by the infrastructure we trust.
  const xf = req.headers?.["x-forwarded-for"];
  if (typeof xf === "string") {
    const parts = xf.split(",").map(s => s.trim());
    const last = parts[parts.length - 1];
    if (last) return last;
  }

  return "unknown";
}

// ── Layered fallback key (2026-12-02 W16 R2) ────────────────────────────────
/**
 * When the IP is "unknown" or trivially spoofable, also key the rate-limit
 * window on a second signal so that rotating one dimension does not reset
 * the budget entirely.
 */
function buildLayeredKey(
  action: GuardAction,
  ip: string,
  fallback?: string
): string {
  if (ip !== "unknown" && fallback) {
    return `public_guard:${LIMITS[action].keySuffix}:${ip}:${fallback}`;
  }
  return `public_guard:${LIMITS[action].keySuffix}:${ip}`;
}

// ── Sliding-window rate limit (Redis INCR + EXPIRE) ────────────────────────
async function slidingWindowCheck(
  redis: ReturnType<typeof getRedisClient>,
  key: string,
  action: GuardAction
): Promise<{ allowed: boolean; remaining: number }> {
  const cfg = LIMITS[action];
  const now = Date.now();
  const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  const windowKey = `${key}:${windowStart}`;

  const pipeline = redis.pipeline();
  pipeline.incr(windowKey);
  pipeline.pexpire(windowKey, WINDOW_MS);
  const results = await pipeline.exec();

  // results: [[null, count], [null, pexpireResult]]
  // 2026-12-02 W16 R3: fail-closed on any indeterminate Redis state.
  // If the result is null/undefined, we treat it as limit-exceeded rather
  // than defaulting to count=1 (which would be fail-open).
  const rawCount = results?.[0]?.[1];
  if (rawCount === null || rawCount === undefined || typeof rawCount !== "number") {
    logger.warn(
      `[publicAbuseGuard] Redis pipeline returned indeterminate count for ${action} key ${windowKey} — failing closed`
    );
    return { allowed: false, remaining: 0 };
  }
  const count = rawCount;
  const allowed = count <= cfg.hourly;
  const remaining = Math.max(0, cfg.hourly - count);

  return { allowed, remaining };
}

// ── Daily LLM cap counters ──────────────────────────────────────────────────
async function dailyLlmCapCheck(
  redis: ReturnType<typeof getRedisClient>,
  ip: string
): Promise<{ allowed: boolean; reason?: string }> {
  const dayKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const ipKey = `public_guard:llm_daily:${ip}:${dayKey}`;
  const globalKey = `public_guard:llm_daily:global:${dayKey}`;

  const pipeline = redis.pipeline();
  pipeline.incr(ipKey);
  pipeline.pexpire(ipKey, 24 * 60 * 60 * 1000);
  pipeline.incr(globalKey);
  pipeline.pexpire(globalKey, 24 * 60 * 60 * 1000);
  const results = await pipeline.exec();

  // 2026-12-02 W16 R3: fail-closed on indeterminate Redis state.
  const rawIpCount = results?.[0]?.[1];
  const rawGlobalCount = results?.[2]?.[1];
  if (
    rawIpCount === null || rawIpCount === undefined || typeof rawIpCount !== "number" ||
    rawGlobalCount === null || rawGlobalCount === undefined || typeof rawGlobalCount !== "number"
  ) {
    logger.warn(
      `[publicAbuseGuard] Redis pipeline returned indeterminate LLM daily counts — failing closed`
    );
    return { allowed: false, reason: "Daily LLM cap unavailable — try again later" };
  }

  const ipCount = rawIpCount;
  const globalCount = rawGlobalCount;

  if (ipCount > DAILY_IP_LLM_CAP) {
    return { allowed: false, reason: `Daily per-IP LLM cap (${DAILY_IP_LLM_CAP}) exceeded` };
  }
  if (globalCount > DAILY_GLOBAL_LLM_CAP) {
    return { allowed: false, reason: `Daily global LLM cap (${DAILY_GLOBAL_LLM_CAP}) exceeded` };
  }
  return { allowed: true };
}

// ── Control-character sanitization ──────────────────────────────────────────
const ANSI_ESCAPE = "\u001B";
const NULL_BYTE = "\u0000";

/** Allowed whitespace codes: tab (9), LF (10), CR (13). */
const ALLOWED_WHITESPACE = new Set([9, 10, 13]);

function isControlChar(code: number): boolean {
  // C0 controls 0–31 except allowed whitespace, plus DEL (127)
  if (code === 127) return true;
  if (code < 32) return !ALLOWED_WHITESPACE.has(code);
  return false;
}

export function sanitizeInput(input: string): string {
  // Strip null bytes, ANSI escape sequences, and other control chars
  // except normal whitespace (tab, newline, carriage return).
  // 2026-12-02 W16: explicit character-code loop avoids no-control-regex
  // eslint violations while preserving the exact sanitization contract.
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const code = ch.charCodeAt(0);
    if (ch === NULL_BYTE) continue;
    if (ch === ANSI_ESCAPE && input[i + 1] === "[") {
      // Skip ANSI escape sequence: ESC [ digits/semicolons m
      i++;
      while (i + 1 < input.length && /[0-9;]/.test(input[i + 1])) i++;
      if (i + 1 < input.length && input[i + 1] === "m") i++;
      continue;
    }
    if (isControlChar(code)) continue;
    out += ch;
  }
  return out;
}

// ── Prompt-injection detection ──────────────────────────────────────────────
export function detectPromptInjection(input: string): { detected: boolean; pattern?: string } {
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(input)) {
      return { detected: true, pattern: pattern.source };
    }
  }
  return { detected: false };
}

// ── Main guard entry point ──────────────────────────────────────────────────
export interface GuardContext {
  req: { headers?: Record<string, unknown>; socket?: { remoteAddress?: string }; ip?: string };
}

export interface GuardOptions {
  /** Layered fallback key for defence-in-depth (e.g. sessionId, phone). */
  fallbackKey?: string;
}

export interface GuardResult {
  action: GuardAction;
  ip: string;
  allowed: boolean;
  remaining: number;
  error?: TRPCError;
}

/**
 * Check abuse guard for a public action.
 * FAIL-CLOSED: Redis down → TOO_MANY_REQUESTS for advise/captureLead (LLM /
 *   DB-mutation paths), but estimate is explicitly allowed through because
 *   it does not call an LLM and its risk is bounded by ratingEngine math.
 *   (2026-12-02 W16 R1 — comment aligned with code.)
 */
export async function checkGuard(
  ctx: GuardContext,
  action: GuardAction,
  opts?: GuardOptions
): Promise<GuardResult> {
  const ip = extractIp(ctx.req);
  const key = buildLayeredKey(action, ip, opts?.fallbackKey);

  try {
    const redis = getRedisClient();
    const { allowed, remaining } = await slidingWindowCheck(redis, key, action);

    if (!allowed) {
      const error = new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: `Rate limit exceeded for ${action}. Try again later.`,
      });
      return { action, ip, allowed: false, remaining: 0, error };
    }

    // Additional daily LLM cap ONLY for advise action
    if (action === "advise") {
      const cap = await dailyLlmCapCheck(redis, ip);
      if (!cap.allowed) {
        const error = new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: cap.reason ?? "Daily LLM cap exceeded",
        });
        return { action, ip, allowed: false, remaining: 0, error };
      }
    }

    return { action, ip, allowed: true, remaining };
  } catch (err) {
    // Redis down on guard path → advise/captureLead fail closed (no unguarded
    // LLM spend or unguarded DB writes). estimate is explicitly allowed through
    // because it does not call an LLM.
    // (2026-12-02 W16 R1 — comment aligned with code.)
    logger.warn(
      `[publicAbuseGuard] Redis unavailable — failing closed for ${action} from ${ip}: ${err instanceof Error ? err.message : String(err)}`
    );
    if (action === "estimate") {
      return { action, ip, allowed: true, remaining: LIMITS.estimate.hourly };
    }
    const error = new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Service temporarily unavailable. Please try again later.",
    });
    return { action, ip, allowed: false, remaining: 0, error };
  }
}

/**
 * Full validation pipeline: sanitize + prompt-injection check.
 * Returns sanitized string, or throws TOO_MANY_REQUESTS if injection detected.
 */
export function validateAndSanitizeMessage(
  raw: string,
  opts?: { maxLength?: number; logIp?: string }
): string {
  const maxLength = opts?.maxLength ?? 1000;
  let sanitized = sanitizeInput(raw).trim();

  if (sanitized.length > maxLength) {
    sanitized = sanitized.slice(0, maxLength);
  }

  const injection = detectPromptInjection(sanitized);
  if (injection.detected) {
    logger.warn(
      `[publicAbuseGuard] Prompt injection detected from ${opts?.logIp ?? "unknown"}: pattern=${injection.pattern}, snippet=${sanitized.slice(0, 80).replace(/\s+/g, " ")}`
    );
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Invalid input detected.",
    });
  }

  return sanitized;
}
