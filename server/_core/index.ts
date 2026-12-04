/**
 * index.ts — InsurePortal POS Shell Server Entry Point
 *
 * Production-hardened Express server with:
 *  - Keycloak OIDC authentication (replaces Manus OAuth)
 *  - Rate limiting (express-rate-limit)
 *  - Security headers (helmet)
 *  - Gzip compression
 *  - OpenTelemetry distributed tracing
 *  - Graceful shutdown (SIGTERM/SIGINT)
 *  - Socket.IO real-time events
 *  - tRPC API
 *  - Daily/weekly settlement crons
 */

import "dotenv/config";
import crypto from "crypto";
import type { EventEmitter } from "events";
// NOTE: ../temporal-worker, ../tbClient and ../fluvio are imported lazily
// inside startServer()'s listen callback. They pull in heavyweight optional
// infra clients (protobufjs-based Temporal codecs etc.) that are only needed
// once the server is actually listening; keeping them out of the module graph
// lets createApp() boot the real HTTP stack in test environments without
// those sidecar dependencies.
import { createServer, type Server } from "http";
import net from "net";
import path from "path";
import { pathToFileURL } from "url";

import { createExpressMiddleware } from "@trpc/server/adapters/express";
import compression from "compression";
import { sql } from "drizzle-orm";
import express, { type Express, type Request } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { SignJWT } from "jose";
// 2026-09-26: named `schedule` import merged into the existing statement —
// `cron.schedule` on NEW schedules trips import/no-named-as-default-member,
// while a second import line trips import/no-duplicates (ESLint ratchet).
// Existing pre-baseline call sites are untouched.
import cron, { schedule as scheduleCron } from "node-cron";
import { RedisStore } from "rate-limit-redis";

import { logger, requestLoggingMiddleware } from "./logger";
import { ddosTelemetryMiddleware } from "../lib/ddosTelemetry";
import { registerLakehouseCron } from "../lakehouseCron";
import { registry, httpRequestDurationMs } from "../metrics";
import { registerParametricCron } from "../parametricCron";
import { createContext } from "./context";
import { registerKeycloakAuthRoutes, KC_SESSION_COOKIE } from "./keycloakAuth";
import { serveStatic, setupVite } from "./vite";
import { loadVaultSecrets } from "../_core/vault";
import { runClaimSlaSweep } from "../cron/claimSlaSweep";
import { runDisputeAutoEscalation } from "../cron/disputeAutoEscalation";
import { runKycExpiryCheck } from "../cron/kycExpiryCheck";
import { runPolicyLifecycleSweep } from "../cron/policyLifecycleSweep";
import { runPoolPeriodCloseSweep, runUsageCoverExpirySweep } from "../cron/poolPeriodCloseSweep";
import {
  startArchivalCronWorker,
  stopArchivalCronWorker,
} from "../lib/archivalCronWorker";
import { startPoolMonitor } from "../lib/dbPoolMonitor";
import { enforceEnvironment } from "../lib/envValidation";
import { startGlBridgeWorker } from "../lib/glBridge";
import { setupGracefulShutdown } from "../lib/gracefulShutdown";
import { runKycRevalidationSweep } from "../lib/kycRevalidation";
// 2026-12-02 (W11 lead merge): autopay engine sweeps (db-injected, fail-closed
// on null db — a skipped pass is logged and retried next tick, never charged).
import { runAutopaySweep, runAutopayRetryPass } from "../lib/autopayEngine";
import { getRedisClient } from "../lib/redisClient";
import { verifyWebhookHmac, captureRawBody } from "../middleware/webhookHmac";
import { restBridgeRouter } from "../restBridge";
import { appRouter } from "../routers";
import { startSarRetryCronSchedule } from "../sar-retry-cron";
import { registerSettlementCron } from "../settlementCron";
import { startAutopayCollectionWorkflow } from "../temporal";
import { initSocketIO } from "../socket";

// ── Environment validation (must run before any service initialization) ────────
enforceEnvironment();

// ── OpenTelemetry (must be imported before any instrumented modules) ───────────
// Tracing is enabled when OTEL_EXPORTER_OTLP_ENDPOINT is set.
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  import("./telemetry").catch(err =>
    logger.warn({ err: String(err) }, "[OTel] Failed to initialise tracing")
  );
}

// ── Port helpers ──────────────────────────────────────────────────────────────

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => server.close(() => resolve(true)));
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

// ── Security middleware loader ────────────────────────────────────────────────
// A failed security-middleware load is FATAL in production: starting without
// CSP/CSRF/XSS/SQLi/attack-prevention layers is worse than not starting at all.
// In development it is warn-only so missing optional deps don't block HMR.
function handleSecurityMiddlewareError(label: string, err: unknown): never | void {
  const message = err instanceof Error ? err.message : String(err);
  if (process.env.NODE_ENV === "production") {
    logger.error(`[Security] FATAL: ${label} failed to load in production:: ${message}`);
    throw err;
  }
  logger.warn(`[Security] ${label} load failed (non-fatal, development only):: ${message}`);
}

// ── Server bootstrap ──────────────────────────────────────────────────────────

/**
 * createApp — builds the fully-middlewared Express app + HTTP server WITHOUT
 * listening and WITHOUT starting background workers (crons, pool monitor,
 * Temporal, Socket.IO side effects that require infra). This is the testable
 * seam used by the HTTP E2E suite (tests/e2e), which boots the real app
 * against a real database on an ephemeral port.
 *
 * Production behavior is unchanged: startServer() below calls createApp() and
 * then performs the listen + background-worker registration exactly as before.
 */
export async function createApp(): Promise<{ app: Express; server: Server }> {
  // ── Vault secret injection (must run before any env-dependent code) ───────────
  // Falls back gracefully when Vault is unavailable (dev/test without Docker).
  await loadVaultSecrets().catch(err =>
    logger.warn("[Vault] Secret injection skipped:: " + (err as Error).message)
  );

  const app = express();
  const server = createServer(app);

  // ── Sprint 70: Graceful Shutdown ──────────────────────────────────────
  // Static ESM imports (previously require() inside try/catch, which silently
  // disabled these in the ESM bundle). Import/registration failures now
  // surface loudly at startup instead of being swallowed.
  const shutdownMiddleware = setupGracefulShutdown(server);
  app.use(shutdownMiddleware);
  logger.info("[Shutdown] Graceful shutdown handler registered");

  // Trust reverse proxy (nginx, Cloudflare, etc.) for accurate IP detection
  app.set("trust proxy", 1);

  // ── B6: DDoS self-telemetry (zero-undelivered-scope, Wave 2d) ─────────────
  // Counts every request per client key per 60s window (in-memory) and
  // persists finished windows to ddos_rate_windows — registered FIRST (right
  // after trust-proxy so req.ip is accurate) so even rate-limited 429s are
  // counted; that rejected traffic is exactly what the telemetry exists to
  // see. Capture is fire-and-forget and can never block/fail a request.
  app.use(ddosTelemetryMiddleware);

  // ── CSP Nonce middleware (must run BEFORE helmet so nonce is available) ────────
  // Generates a fresh per-request nonce and attaches it to res.locals.
  // The Vite-built HTML template reads res.locals.cspNonce via the SSR entry.
  app.use((_req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString("base64");
    next();
  });

  // Named helper so esbuild can parse the CSP directive array correctly.
  // Helmet 8.x accepts (req, res) => string entries in directive arrays.
  function getNonce(
    _req: unknown,
    res: { locals: { cspNonce: string } }
  ): string {
    return `'nonce-${res.locals.cspNonce}'`;
  }

  // ── Security headers ────────────────────────────────────────────────────────
  const isDev = process.env.NODE_ENV === "development";
  const keycloakOrigin = process.env.KEYCLOAK_URL
    ? new URL(process.env.KEYCLOAK_URL).origin
    : null;
  const keycloakSrc = keycloakOrigin ? [keycloakOrigin] : [];

  // Analytics endpoint for Manus built-in analytics
  const analyticsOrigin = process.env.VITE_ANALYTICS_ENDPOINT
    ? new URL(process.env.VITE_ANALYTICS_ENDPOINT).origin
    : null;
  const analyticsSrc = analyticsOrigin ? [analyticsOrigin] : [];

  app.use(
    helmet({
      contentSecurityPolicy: isDev
        ? false // Vite HMR requires relaxed CSP in dev
        : {
            useDefaults: false,
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: [
                "'self'",
                // Per-request nonce for any remaining inline scripts
                getNonce as unknown as string,
                // Strict-dynamic allows nonce-trusted scripts to load others
                "'strict-dynamic'",
              ],
              scriptSrcAttr: ["'none'"],
              styleSrc: [
                "'self'",
                "'unsafe-inline'", // Required for Tailwind CSS-in-JS
                "https://fonts.googleapis.com",
              ],
              fontSrc: ["'self'", "https://fonts.gstatic.com"],
              imgSrc: ["'self'", "data:", "blob:", "https:"],
              mediaSrc: ["'self'", "blob:"],
              connectSrc: [
                "'self'",
                ...keycloakSrc,
                ...analyticsSrc,
                // Allow WebSocket for Socket.IO
                "ws:",
                "wss:",
              ],
              frameSrc: [...keycloakSrc],
              frameAncestors: ["'none'"],
              objectSrc: ["'none'"],
              baseUri: ["'self'"],
              formAction: ["'self'", ...keycloakSrc],
              manifestSrc: ["'self'"],
              workerSrc: ["'self'", "blob:"],
              childSrc: ["'self'", "blob:"],
              upgradeInsecureRequests: [],
              blockAllMixedContent: [],
            },
          },
      crossOriginEmbedderPolicy: false,
      // HSTS: 1 year, include subdomains, preload-ready
      hsts: {
        maxAge: 31_536_000,
        includeSubDomains: true,
        preload: true,
      },
      // Prevent MIME-type sniffing
      noSniff: true,
      // Deny framing entirely
      frameguard: { action: "deny" },
      // Referrer policy
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
      // Permissions policy (disable dangerous browser features)
      permittedCrossDomainPolicies: { permittedPolicies: "none" },
    })
  );

  // Permissions-Policy header (not yet in helmet 7.x — set manually)
  app.use((_req, res, next) => {
    res.setHeader(
      "Permissions-Policy",
      "geolocation=(), microphone=(), camera=(), payment=(), usb=(), bluetooth=()"
    );
    next();
  });

  // ── X-Request-ID (distributed tracing correlation) ───────────────────────────────
  app.use((req, res, next) => {
    const reqId =
      (req.headers["x-request-id"] as string) || crypto.randomUUID();
    req.headers["x-request-id"] = reqId;
    res.setHeader("X-Request-ID", reqId);
    next();
  });

  // ── Per-request structured logging (F-07) ─────────────────────────────────
  // Attaches a pino child logger (with requestId/traceId) to req.log and emits
  // one structured log line per response. Runs AFTER the X-Request-ID
  // middleware above so the logged requestId matches the response header and
  // the tRPC context requestId (server/_core/context.ts).
  app.use(requestLoggingMiddleware);

  // ── Compression ─────────────────────────────────────────────────
  app.use(compression());

  // ── Rate limiting ────────────────────────────────────────────────────────────
  // Use Redis store in production for distributed rate limiting across replicas.
  // Falls back to in-memory store if Redis is unavailable.
  // Build a factory so each limiter gets its own RedisStore instance (required by express-rate-limit).
  // Falls back to undefined (in-memory) if Redis is unavailable.
  function makeRedisStore(prefix: string): RedisStore | undefined {
    // Skip Redis store when REDIS_URL is not set (dev without Docker).
    // Rate limiting falls back to in-memory store.
    if (!process.env.REDIS_URL) return undefined;
    try {
      const redisClient = getRedisClient();
      return new RedisStore({
        sendCommand: (...args: string[]) =>
          (
            redisClient as unknown as {
              call: (...a: unknown[]) => Promise<number>;
            }
          ).call(...args),
        prefix: `rl:insureportal:${prefix}:`,
      });
    } catch {
      return undefined;
    }
  }

  // Global limiter: generous limits to avoid blocking SPA asset loading.
  // In development, Vite HMR loads hundreds of modules on page load.
  // Production: 1000 req/15min is sufficient for normal API usage.
  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: isDev ? 5000 : 1000,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore("global"),
    message: { error: "Too many requests, please try again later." },
    // Skip rate limiting for static assets, Vite HMR, and health checks
    skip: req => {
      const path = req.path;
      return (
        path.startsWith("/@") || // Vite internal (/@vite, /@react-refresh, /@fs)
        path.startsWith("/src/") || // Vite dev module serving
        path.startsWith("/node_modules/") || // Vite dep pre-bundling
        path.startsWith("/assets/") || // Built static assets
        path.endsWith(".js") ||
        path.endsWith(".css") ||
        path.endsWith(".map") ||
        path.endsWith(".ico") ||
        path.endsWith(".png") ||
        path.endsWith(".svg") ||
        path.endsWith(".woff2") ||
        path === "/api/health"
      );
    },
  });
  app.use(globalLimiter);

  // Stricter limiter for auth endpoints: 50 requests per 15 minutes per IP
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 50,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore("auth"),
    message: {
      error: "Too many authentication attempts, please try again later.",
    },
  });
  app.use("/api/auth", authLimiter);

  // F6-5: agent PIN endpoints live under /api/trpc, outside the /api/auth
  // limiter above. A 4–8 digit PIN space is brute-forceable at the global
  // limit (1000 req/15min/IP), so credential-verifying procedures get their
  // own strict limiter (20 req/15min/IP). tRPC batch URLs share the same
  // /api/trpc/<procedure> path prefix, so batched calls are covered too.
  const pinAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: isDev ? 200 : 20,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore("pin-auth"),
    message: {
      error: "Too many PIN attempts, please try again later.",
    },
  });
  const PIN_AUTH_PATHS = [
    "/api/trpc/agent.login",
    "/api/trpc/agent.register",
    "/api/trpc/pinReset.requestOtp",
    "/api/trpc/pinReset.resetPin",
    "/api/v1/trpc/agent.login",
    "/api/v1/trpc/agent.register",
    "/api/v1/trpc/pinReset.requestOtp",
    "/api/v1/trpc/pinReset.resetPin",
  ];
  app.use(PIN_AUTH_PATHS, pinAuthLimiter);

  // ── Stripe Webhook (must be BEFORE express.json() for signature verification) ──
  app.post(
    "/api/stripe/webhook",
    express.raw({ type: "application/json" }),
    async (req, res) => {
      try {
        const { handleStripeWebhook } = await import(
          "../stripe/webhookHandler"
        );
        // 2026-11-26 (W21): `await` so a rejected webhook handler is observed
        // by this catch (logs + 500) instead of escaping as an unhandled
        // rejection (W19 class).
        return await handleStripeWebhook(req, res);
      } catch (err: any) {
        logger.error("[Stripe Webhook] Handler load error:: " + err.message);
        return res.status(500).json({ error: "Webhook handler unavailable" });
      }
    }
  );

  // ── P1-A: Inbound Webhooks with HMAC-SHA256 verification ────────────────────
  // DD-TSSEC (A7-9): these routes MUST be registered BEFORE the global
  // express.json() below — captureRawBody can only read the request stream
  // while it is unconsumed. Registered after the global parser, the stream is
  // already ended and verification never ran (requests hung or 400'd).
  // Handlers parse JSON from the verified raw body themselves; payload
  // contents are never logged — only the event type.
  const parseWebhookJson = (req: Request): Record<string, unknown> => {
    const raw = (req as { rawBody?: Buffer }).rawBody;
    if (!raw || raw.length === 0) return {};
    return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  };

  app.post(
    "/webhooks/tigerbeetle",
    captureRawBody,
    verifyWebhookHmac("TIGERBEETLE_WEBHOOK_SECRET"),
    async (req, res) => {
      try {
        const { event } = parseWebhookJson(req);
        logger.info(`[Webhook/TB] event=${String(event)}`);
        res.json({ received: true });
      } catch (err) {
        logger.error("[Webhook/TB] Handler error:: " + String(err));
        res.status(400).json({ error: "Invalid webhook payload" });
      }
    }
  );

  // DD-TSSEC (A7-10): Termii delivery-report webhooks have NO native HMAC
  // signing scheme — the previous "x-termii-signature" contract was invented.
  // The route is therefore fail-closed in EVERY environment: until an
  // operator provisions TERMII_WEBHOOK_SECRET (e.g. an edge proxy that signs
  // verified Termii deliveries) no delivery is accepted, and no dev bypass
  // exists to pretend otherwise.
  app.post(
    "/webhooks/termii",
    captureRawBody,
    verifyWebhookHmac("TERMII_WEBHOOK_SECRET", "x-termii-signature", {
      failClosed: true,
    }),
    async (req, res) => {
      try {
        const { event } = parseWebhookJson(req);
        logger.info(`[Webhook/Termii] event=${String(event)}`);
        res.json({ received: true });
      } catch (err) {
        logger.error("[Webhook/Termii] Handler error:: " + String(err));
        res.status(400).json({ error: "Invalid webhook payload" });
      }
    }
  );

  // W7-B6 (2026-10-03): Paystack premium-payment webhook. Raw body captured
  // here; the handler verifies HMAC-SHA512 itself (Paystack's native scheme —
  // the SHA256 verifyWebhookHmac middleware does not apply). Fail-closed on
  // missing secret and on any signature mismatch.
  app.post(
    "/webhooks/paystack",
    captureRawBody,
    async (req, res) => {
      try {
        const { handlePaystackWebhook } = await import(
          "../paystack/webhookHandler"
        );
        return await handlePaystackWebhook(req, res);
      } catch (err) {
        logger.error("[Paystack Webhook] Handler load error:: " + String(err));
        res.status(500).json({ error: "Webhook handler unavailable" });
      }
    }
  );

  app.post(
    "/webhooks/partner",
    captureRawBody,
    verifyWebhookHmac("PARTNER_WEBHOOK_SECRET"),
    async (req, res) => {
      try {
        const { event } = parseWebhookJson(req);
        logger.info(`[Webhook/Partner] event=${String(event)}`);
        res.json({ received: true });
      } catch (err) {
        logger.error("[Webhook/Partner] Handler error:: " + String(err));
        res.status(400).json({ error: "Invalid webhook payload" });
      }
    }
  );

  // ── Body parsers ─────────────────────────────────────────────────
  // SECURITY: Limit request body size to 10MB (was 50MB) to prevent DoS via large payloads.
  // File uploads should use multipart/form-data with streaming, not JSON body.
  // Webhook routes above are registered before this parser intentionally (see
  // the DD-TSSEC note on the webhook block); their bodies were buffered by
  // express.raw inside captureRawBody, which marks the request as parsed so
  // this global parser passes them through untouched.
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ limit: "10mb", extended: true }));

  // ── Sprint 70: Production Middleware Stack ──────────────────────────────
  // SECURITY middleware — fatal in production, warn-only in development.
  try {
    const secMod = await import("../middleware/securityHardening.js");
    secMod.applySecurityMiddleware(app);
    logger.info(
      "[Security] Hardening middleware applied (CSP, HSTS, CSRF, XSS, SQLi, rate limiting, CORS)"
    );
  } catch (secErr) {
    handleSecurityMiddlewareError("Hardening middleware", secErr);
  }

  try {
    const logMod = await import("../middleware/structuredLogging.js");
    app.use(logMod.structuredLoggingMiddleware);
    logger.info("[Middleware] Structured logging enabled");
  } catch (e) {
    logger.warn("[Middleware] Structured logging failed:: " + (e as any).message);
  }

  try {
    // apiVersioningMiddleware loaded from middleware/apiVersioning
    const verMod = await import("../middleware/apiVersioning.js");
    app.use("/api", verMod.apiVersionMiddleware);
    logger.info("[Middleware] API versioning enabled");
  } catch (e) {
    logger.warn("[Middleware] API versioning failed:: " + (e as any).message);
  }

  // 2026-09-19 (P-wave, perf hotspot #5): the dedicated response-compression
  // middleware (formerly middleware/responseCompression.ts) was REMOVED. It
  // re-gzipped every JSON >1KB with synchronous zlib.gzipSync on the event
  // loop ON TOP of compression() already mounted above (line ~267) — double
  // compression, double JSON.stringify, blocked event loop. compression()
  // (streaming, async) remains the single compression layer.

  // ── Sprint 71: Multi-Language Security Orchestrator (Rust DDoS + Go PBAC + Python Fraud ML) ──
  // SECURITY middleware — fatal in production, warn-only in development.
  try {
    const orchMod = await import("../middleware/securityOrchestrator.js");
    orchMod.applySecurityOrchestrator(app);
    logger.info(
      "[Security] Multi-language security orchestrator registered (Rust DDoS, Go PBAC, Python Fraud ML)"
    );
  } catch (e) {
    handleSecurityMiddlewareError("Security orchestrator", e);
  }

  // ── Sprint 71: Financial Attack Prevention Middleware ──
  // SECURITY middleware — fatal in production, warn-only in development.
  try {
    const finMod = await import("../middleware/financialAttackPrevention.js");
    finMod.applyFinancialAttackPrevention(app);
    logger.info(
      "[Security] Financial attack prevention registered (replay, card-testing, ATO, collusion, exfiltration)"
    );
  } catch (e) {
    handleSecurityMiddlewareError("Financial attack prevention", e);
  }

  // ── HTTP request duration instrumentation ─────────────────────────────────
  app.use((req, res, next) => {
    const start = Date.now();
    res.on("finish", () => {
      const route = req.route?.path ?? req.path ?? "unknown";
      httpRequestDurationMs
        .labels(req.method, route, String(res.statusCode))
        .observe(Date.now() - start);
    });
    next();
  });

  // ── API versioning ────────────────────────────────────────────────────────
  // All /api/* responses carry X-API-Version for clients to detect breaking changes.
  // The tRPC endpoint is mounted at /api/trpc (v1 implicit).
  // Future breaking changes will be served at /api/v2/trpc while v1 remains live
  // during a deprecation window (minimum 6 months).
  const API_VERSION = process.env.API_VERSION ?? "1.0.0";
  app.use("/api", (_req, res, next) => {
    res.setHeader("X-API-Version", API_VERSION);
    res.setHeader("X-API-Deprecated", "false");
    next();
  });

  // /api/v1/trpc — explicit versioned alias (same router, zero overhead)
  app.use(
    "/api/v1/trpc",
    createExpressMiddleware({ router: appRouter, createContext })
  );

  // ── Keycloak auth routes (/api/auth/login, /callback, /logout, /me) ─────────
  registerKeycloakAuthRoutes(app);

  // ── DEV-ONLY: Auto-login bypass for testing (no Keycloak required) ──────────
  if (process.env.NODE_ENV === "development") {
    app.get("/api/dev-login", async (req, res) => {
      const { getJwtSecret } = await import("../lib/envValidation");
      const jwtSecret = new TextEncoder().encode(getJwtSecret());
      const sessionJwt = await new SignJWT({
        sub: "dev-admin-001",
        name: "Dev Admin",
        email: "admin@insureportal.dev",
        role: "admin",
        accessToken: "dev-access-token",
      })
        .setProtectedHeader({ alg: "HS256" })
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime("8h")
        .sign(jwtSecret);

      res.cookie(KC_SESSION_COOKIE, sessionJwt, {
        httpOnly: true,
        path: "/",
        sameSite: "none",
        secure:
          req.protocol === "https" ||
          (req.headers["x-forwarded-proto"] ?? "").toString().includes("https"),
        maxAge: 8 * 60 * 60 * 1000,
      });

      // S94-06: Prevent open redirect — validate returnTo is internal path only
      const rawReturnTo =
        (req.query.returnTo as string) || "/agent-float-forecasting";
      const safeReturnTo =
        rawReturnTo.startsWith("/") &&
        !rawReturnTo.startsWith("//") &&
        !/[\\/][@\\]/.test(rawReturnTo.charAt(1))
          ? rawReturnTo
          : "/";
      res.redirect(safeReturnTo);
    });
    logger.info(
      "[DEV] Auto-login bypass available at GET /api/dev-login?returnTo=/path"
    );
  }

  // ── Socket.IO ────────────────────────────────────────────────────────────────
  // Skipped under NODE_ENV=test: initSocketIO starts a permanent polling
  // interval that would keep a short-lived test process alive, and the HTTP
  // E2E suite exercises the request/response surface only.
  if (process.env.NODE_ENV !== "test") {
    initSocketIO(server);
  }

  // ── tRPC API ─────────────────────────────────────────────────────────────────
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
      onError: ({ error, type, path, input, ctx }) => {
        // Log all internal server errors (5xx) — client errors (4xx) are expected
        if (error.code === "INTERNAL_SERVER_ERROR") {
          logger.error({
            err: error.message,
            type,
            path,
            userId: (ctx as any)?.user?.id,
            requestId: (ctx as any)?.requestId,
          }, "[tRPC] Internal server error");
        } else if (error.code !== "UNAUTHORIZED" && error.code !== "NOT_FOUND") {
          logger.warn({
            code: error.code,
            type,
            path,
            requestId: (ctx as any)?.requestId,
          }, "[tRPC] Procedure error");
        }
      },
    })
  );

  // ── REST Bridge (Management PWA, Customer Portal, Super Admin) ─────────────
  // Maps GET/POST/PUT/DELETE /api/v1/* to tRPC procedures and DB helpers.
  app.use("/api/v1", restBridgeRouter);

  // NOTE (DD-TSSEC A7-9): the /webhooks/* routes formerly registered here —
  // AFTER the global express.json() — have moved above the body parsers so
  // captureRawBody sees an unconsumed stream and HMAC verification can run.

  // ── Scheduled cron handlers ──────────────────────────────────────────────────
  const { handleMonthlyInvoiceCron } = await import(
    "../scheduled/monthlyInvoiceCron"
  );
  app.post("/api/scheduled/monthly-invoices", handleMonthlyInvoiceCron);

  // ── Health check ─────────────────────────────────────────────────────────────
  app.get("/api/health", async (_req, res) => {
    const checks: Record<string, string> = {};
    const latencies: Record<string, number> = {};

    // ── DB connectivity + latency ──────────────────────────────────────────
    try {
      const { Pool } = await import("pg");
      const pool = new Pool({
        connectionString: process.env.POSTGRES_URL ?? process.env.DATABASE_URL,
        max: 1,
        connectionTimeoutMillis: 3000,
      });
      const t0 = Date.now();
      await pool.query("SELECT 1");
      latencies.db = Date.now() - t0;
      await pool.end();
      checks.db = "connected";
    } catch {
      checks.db = "error";
      latencies.db = -1;
    }

    // ── Redis ping ─────────────────────────────────────────────────────────
    try {
      const { getRedisClient } = await import("../lib/redisClient");
      const redis = getRedisClient();
      const t0 = Date.now();
      await redis.ping();
      latencies.redis = Date.now() - t0;
      checks.redis = "connected";
    } catch {
      checks.redis = "unavailable";
      latencies.redis = -1;
    }

    // ── MinIO / S3 reachability ────────────────────────────────────────────
    try {
      const minioUrl = process.env.MINIO_ENDPOINT ?? "http://minio:9000";
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2000);
      const resp = await fetch(`${minioUrl}/minio/health/live`, {
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      latencies.minio = Date.now() - t0;
      checks.minio = resp.ok ? "reachable" : "degraded";
    } catch {
      checks.minio = "unavailable";
      latencies.minio = -1;
    }

    // ── Kafka / Redpanda broker reachability ──────────────────────────────
    try {
      const kafkaUrl = process.env.KAFKA_ADMIN_URL ?? "http://redpanda:9644";
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2000);
      const resp = await fetch(`${kafkaUrl}/v1/cluster`, {
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      latencies.kafka = Date.now() - t0;
      checks.kafka = resp.ok ? "reachable" : "degraded";
    } catch {
      checks.kafka = "unavailable";
      latencies.kafka = -1;
    }

    // ── Keycloak configuration ─────────────────────────────────────────────
    checks.keycloak = process.env.KEYCLOAK_URL
      ? "configured"
      : "not configured";

    // ── TB sidecar ────────────────────────────────────────────────────────
    try {
      const { tbIsHealthy } = await import("../tbClient");
      checks.tbSidecar = (await tbIsHealthy()) ? "running" : "offline";
    } catch {
      checks.tbSidecar = "offline";
    }

    const allCritical = checks.db === "connected";
    res.json({
      status: allCritical ? "ok" : "degraded",
      version: process.env.npm_package_version ?? "1.0.0",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      checks,
      latencies,
      // Legacy fields for backward compat with existing SystemHealth.tsx
      db: checks.db,
      redis: checks.redis,
      minio: checks.minio,
      kafka: checks.kafka,
      keycloak: checks.keycloak,
      tbSidecar: checks.tbSidecar,
    });
  });

  // ── Circuit Breaker Status ────────────────────────────────────────────────

  // ── Kubernetes readiness probe (/api/ready) ───────────────────────────────
  // Returns 200 only when all critical dependencies are reachable.
  // Used by Kubernetes readinessProbe to gate traffic routing.
  app.get("/api/ready", async (_req, res) => {
    const checks: Record<string, boolean> = {};
    const degradedNote: Record<string, string> = {};
    // Check PostgreSQL
    try {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (db) {
        await db.execute(sql`SELECT 1`);
        checks.postgres = true;
      } else {
        checks.postgres = false;
      }
    } catch { checks.postgres = false; }
    // Check Redis
    try {
      const { getRedisClient } = await import("../lib/redisClient");
      const redis = getRedisClient();
      if (redis) {
        await redis.ping();
        checks.redis = true;
      } else {
        checks.redis = false;
      }
    } catch { checks.redis = false; }
    // Check TigerBeetle sidecar
    try {
      const { tbIsHealthy } = await import("../tbClient");
      checks.tigerbeetle = await tbIsHealthy();
    } catch { checks.tigerbeetle = false; }

    // ── OPS-9: additional dependency probes (Kafka, MinIO, Temporal, Keycloak)
    // These report into `degraded` — a failure marks the pod degraded but only
    // CRITICAL deps (postgres/redis/tigerbeetle) gate traffic by default.
    // Promote any probe to critical via READY_CRITICAL_DEPS="kafka,minio,...".
    const degraded: string[] = [];
    const httpProbe = async (url: string, timeoutMs = 2000): Promise<boolean> => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        const resp = await fetch(url, { signal: ctrl.signal });
        clearTimeout(t);
        return resp.ok;
      } catch { return false; }
    };
    const tcpProbe = async (host: string, port: number, timeoutMs = 2000): Promise<boolean> => {
      try {
        const net = await import("node:net");
        return await new Promise<boolean>(resolve => {
          const sock = net.connect({ host, port, timeout: timeoutMs });
          sock.once("connect", () => { sock.destroy(); resolve(true); });
          sock.once("timeout", () => { sock.destroy(); resolve(false); });
          sock.once("error", () => { sock.destroy(); resolve(false); });
        });
      } catch { return false; }
    };

    // Kafka (Redpanda/Kafka admin HTTP endpoint; skipped when eventing disabled)
    if (process.env.KAFKA_ENABLED === "false") {
      checks.kafka = true; // intentionally disabled
    } else {
      const kafkaAdmin = process.env.KAFKA_ADMIN_URL ?? "http://redpanda:9644";
      checks.kafka = await httpProbe(`${kafkaAdmin}/v1/cluster`);
    }
    // MinIO / S3
    checks.minio = await httpProbe(
      `${process.env.MINIO_ENDPOINT ?? "http://minio:9000"}/minio/health/live`
    );
    // Temporal (gRPC TCP reachability; skipped when Temporal not configured)
    if (process.env.TEMPORAL_ADDRESS) {
      const [host, port] = process.env.TEMPORAL_ADDRESS.split(":");
      checks.temporal = await tcpProbe(host, Number(port ?? 7233));
    } else {
      checks.temporal = true; // in-process/optional — nothing to probe
      degradedNote.temporal = "not configured (node-cron fallback active)";
    }
    // Keycloak (OIDC discovery doc)
    if (process.env.KEYCLOAK_URL) {
      checks.keycloak = await httpProbe(
        `${process.env.KEYCLOAK_URL}/realms/${process.env.KEYCLOAK_REALM ?? "master"}/.well-known/openid-configuration`
      );
    } else {
      checks.keycloak = process.env.NODE_ENV === "production" ? false : true;
      if (process.env.NODE_ENV === "production")
        degradedNote.keycloak = "KEYCLOAK_URL not configured in production";
    }

    const criticalDeps = new Set(
      (process.env.READY_CRITICAL_DEPS ?? "postgres,redis,tigerbeetle")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
    );
    for (const [dep, ok] of Object.entries(checks)) {
      if (!ok && !criticalDeps.has(dep)) degraded.push(dep);
    }
    const criticalReady = [...criticalDeps].every(dep => checks[dep] !== false);
    const allReady = criticalReady && degraded.length === 0;
    res.status(criticalReady ? 200 : 503).json({
      ready: criticalReady,
      status: allReady ? "ready" : criticalReady ? "degraded" : "not_ready",
      checks,
      degraded,
      degradedNotes: degradedNote,
      criticalDeps: [...criticalDeps],
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/api/health/circuits", async (_req, res) => {
    const { getCircuitBreakerStatus } = await import("../lib/resilientFetch");
    const { getDistributedStateStatus } = await import(
      "../lib/distributedState"
    );
    const circuits = getCircuitBreakerStatus();
    const stateStore = getDistributedStateStatus();
    const openCount = Object.values(circuits).filter(
      c => c.state === "open"
    ).length;
    res.json({
      status: openCount === 0 ? "healthy" : "degraded",
      openCircuits: openCount,
      circuits,
      stateStore,
    });
  });

  // ── Prometheus metrics ─────────────────────────────────────────────────────
  // Exposed at GET /api/metrics in Prometheus text format.
  // In production, restrict access to internal network or add Bearer auth.
  app.get("/api/metrics", async (_req, res) => {
    try {
      const metrics = await registry.metrics();
      res.set("Content-Type", registry.contentType);
      res.end(metrics);
    } catch (err) {
      res.status(500).end(String(err));
    }
  });

  // ── Real-Time Fraud Alert SSE Stream ────────────────────────────────────────
  // Clients connect to GET /api/fraud/alerts/stream to receive live alerts.
  // Uses Server-Sent Events (SSE) — no WebSocket upgrade needed.
  app.get("/api/fraud/alerts/stream", (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // Disable nginx buffering
    });
    res.flushHeaders();

    // Send heartbeat every 30s to keep connection alive
    const heartbeat = setInterval(() => {
      res.write(":heartbeat\n\n");
    }, 30_000);

    // Subscribe to fraud alert events (dynamic import to avoid require() in ESM)
    const onAlert = (alert: unknown) => {
      res.write(`data: ${JSON.stringify(alert)}\n\n`);
    };
    let fraudAlertBus: EventEmitter | undefined;
    import("../lib/fraudDetectionEngine")
      .then(mod => {
        fraudAlertBus = mod.fraudAlertBus;
        fraudAlertBus.on("alert", onAlert);
      })
      .catch(err =>
        logger.warn("[Fraud SSE] Could not load fraudDetectionEngine:: " + String(err))
      );

    // Clean up on disconnect
    req.on("close", () => {
      clearInterval(heartbeat);
      if (fraudAlertBus) fraudAlertBus.off("alert", onAlert);
    });
  });

  // ── Frontend ──────────────────────────────────────────────────────────────
  // Skipped entirely in test runs (NODE_ENV=test): the E2E suite only exercises
  // the API surface and must not require a client build.
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else if (process.env.NODE_ENV !== "test") {
    serveStatic(app);
  }

  return { app, server };
}

// ── Production entry point ──────────────────────────────────────────────────────
// Registers background workers, binds the port and installs signal handlers.
// Only invoked when this file is run directly (see the guard at the bottom).
async function startServer() {
  const { server } = await createApp();

  // ── Sprint 70: DB Pool Monitor ──────────────────────────────────────
  startPoolMonitor(60000);
  logger.info("[DBPool] Connection pool monitoring started");

  // ── Sprint 70: Cron Jobs ──────────────────────────────────────────
  cron.schedule("*/15 * * * *", runDisputeAutoEscalation); // Every 15 min
  cron.schedule("0 6 * * *", runKycExpiryCheck); // Daily at 6 AM
  // 2026-12-01 (W5-B item 4, lead merge-time registration): claims SLA breach
  // sweep on the dispute-escalation cadence (every 15 min). Uses the named
  // `scheduleCron` import — new `cron.schedule` call sites trip
  // import/no-named-as-default-member (see the note at the import block).
  // The sweep is idempotent (UNIQUE(claim_id, sla_type)) and error-logged.
  scheduleCron("*/15 * * * *", () => {
    runClaimSlaSweep().catch(err =>
      logger.error(
        `[Cron] claimSlaSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Every 15 min
  // 2026-12-04 (W35): trial-cover conversion/expiry sweep (hourly) and
  // parametric trigger sweep (daily 05:30, after the Open-Meteo observation
  // settles). Both idempotent (metadata watermark / (trigger,feed_ref)
  // unique); DB resolved inside the sweeps so boot never blocks.
  scheduleCron("23 * * * *", () => {
    (async () => {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (!db) return;
      const { sweepTrialCovers } = await import("../lib/trialCover");
      await sweepTrialCovers(db);
    })().catch(err =>
      logger.error(
        `[Cron] trialCoverSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Hourly at :23
  scheduleCron("30 5 * * *", () => {
    (async () => {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (!db) return;
      const { sweepParametricTriggers } = await import("../lib/parametricTriggers");
      await sweepParametricTriggers(db);
    })().catch(err =>
      logger.error(
        `[Cron] parametricTriggerSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Daily 05:30
  // 2026-12-04 (W35-P2 #31/#34): admin anomaly detection (hourly) + API-key
  // rotation sweep (daily 04:45). Idempotent; DB resolved inside.
  scheduleCron("41 * * * *", () => {
    (async () => {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (!db) return;
      const { detectAdminAnomalies } = await import("../lib/adminAnomaly");
      await detectAdminAnomalies(db);
    })().catch(err =>
      logger.error(
        `[Cron] adminAnomalySweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Hourly at :41
  scheduleCron("45 4 * * *", () => {
    (async () => {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (!db) return;
      const { sweepApiKeyRotation } = await import("../lib/apiKeyRotation");
      await sweepApiKeyRotation(db);
    })().catch(err =>
      logger.error(
        `[Cron] apiKeyRotationSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Daily 04:45
  // 2026-12-01 (W7-C item 2, lead merge-time registration): event-based KYC
  // revalidation sweep — PII-change regression + 24h sanctions re-screen.
  // Idempotent (kyc_revalidation_tracker watermarks); an outage defers a
  // session WITHOUT advancing its watermark so it is retried, never silently
  // screened. Uses the `scheduleCron` named import (see the note at the
  // import block).
  scheduleCron("17 */6 * * *", () => {
    runKycRevalidationSweep().catch(err =>
      logger.error(
        `[Cron] kycRevalidationSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Every 6 hours at :17
  // 2026-12-02 (W13): autopay daily sweep — node-cron TRIGGER starts Temporal
  // PremiumCollectionWorkflow. If Temporal is down, falls back to direct execution.
  scheduleCron("0 6 * * *", () => {
    (async () => {
      const workflowId = await startAutopayCollectionWorkflow();
      if (workflowId) { logger.info(`[Cron] Autopay sweep delegated to Temporal ${workflowId}`); return; }
      logger.warn("[Cron] Temporal unavailable — running autopay sweep directly");
      const { getDb } = await import("../db"); const db = await getDb();
      if (!db) { logger.error("[Cron] autopaySweep skipped: db unavailable"); return; }
      const { runAutopaySweep } = await import("../lib/autopayEngine");
      await runAutopaySweep(db, { now: new Date() });
    })().catch(err => logger.error(`[Cron] autopaySweep rejected: ${err instanceof Error ? err.message : String(err)}`));
  }); // Daily at 06:00
  // 2026-12-02 (W13): autopay retry pass — same Temporal-primary + direct-fallback.
  scheduleCron("13 */6 * * *", () => {
    (async () => {
      const { startAutopayCollectionWorkflow } = await import("../temporal");
      const workflowId = await startAutopayCollectionWorkflow();
      if (workflowId) { logger.info(`[Cron] Autopay retry delegated to Temporal ${workflowId}`); return; }
      logger.warn("[Cron] Temporal unavailable — running autopay retry directly");
      const { getDb } = await import("../db"); const db = await getDb();
      if (!db) { logger.error("[Cron] autopayRetryPass skipped: db unavailable"); return; }
      const { runAutopayRetryPass } = await import("../lib/autopayEngine");
      await runAutopayRetryPass(db, { now: new Date() });
    })().catch(err => logger.error(`[Cron] autopayRetryPass rejected: ${err instanceof Error ? err.message : String(err)}`));
  }); // Every 6 hours at :13
  // H-wave (2026-09): the INS-1 lapse/expiry sweeper existed but was never
  // scheduled — wire it onto the same node-cron pattern, daily at 3 AM.
  // The sweep is idempotent and error-logged (see cron/policyLifecycleSweep).
  cron.schedule("0 3 * * *", () => {
    runPolicyLifecycleSweep().catch(err =>
      logger.error(
        `[Cron] policyLifecycleSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Daily at 3 AM

  // Q-wave Q3 (2026-09-25): pool period-close + usage-cover expiry sweeps,
  // same node-cron pattern. Both idempotent and error-logged
  // (see cron/poolPeriodCloseSweep).
  scheduleCron("0 4 * * *", () => {
    runPoolPeriodCloseSweep().catch(err =>
      logger.error(
        `[Cron] poolPeriodCloseSweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Daily at 4 AM
  scheduleCron("0 * * * *", () => {
    runUsageCoverExpirySweep().catch(err =>
      logger.error(
        `[Cron] usageCoverExpirySweep rejected: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }); // Hourly

  // SAR retry cron — every 15 minutes, retries pending NFIU submissions
  startSarRetryCronSchedule();
  // 2026-11-30 (W4-A item 2): TB→GL bridge worker — drains the GL posting
  // outbox (60s interval + startup catch-up; sar-retry-cron pattern).
  startGlBridgeWorker(async () => (await import("../db")).getDb());
  logger.info(
    "[Cron] Dispute auto-escalation (15min), KYC expiry check (daily 06:00), policy lifecycle sweep (daily 03:00) and SAR retry (15min) registered"
  );

  // ── Start listening ───────────────────────────────────────────────────────────
  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    logger.info(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, "0.0.0.0", () => {
    logger.info(`Server running on http://localhost:${port}/`);
    logger.info("[REDACTED]");
    // Register settlement crons
    registerSettlementCron();
    // Register lakehouse daily snapshot crons (02:00–02:15 WAT)
    registerLakehouseCron();
    // Q-wave Q2 (2026-09-25): parametric trigger evaluation cron
    // (node-cron pattern, same as settlement/lakehouse; idempotent per
    // evaluation window — see server/parametricCron.ts).
    registerParametricCron();
    // 2026-11-29 (DECON): ERP auto-retry worker removed with the erp
    // router — non-insurance vertical (decon-audit REMOVE class).
    // Start archival cron worker (S60-3)
    startArchivalCronWorker();
    // Ensure Fluvio topics exist (idempotent)
    import("../fluvio")
      .then(({ ensureFluvioTopics }) => ensureFluvioTopics())
      .catch(err =>
        logger.warn("[Fluvio] Topic creation failed:: " + (err as Error).message)
      );
    // Dapr sidecar warm-up (non-fatal) — ported from insureportal
    // server/_core/index.ts (2026-11-28, C3 consolidate/insureportal-merge);
    // adapted to root's daprHealthCheck API.
    import("../daprClient")
      .then(({ daprHealthCheck }) => daprHealthCheck())
      .then(({ healthy }) => {
        if (healthy) logger.info("[Dapr] Sidecar connected");
        else logger.warn("[Dapr] Sidecar unavailable (non-fatal)");
      })
      .catch(err =>
        logger.warn("[Dapr] Sidecar unavailable (non-fatal): " + (err as Error).message)
      );
    // Seed TigerBeetle system accounts (idempotent — safe to call on every startup)
    import("../tbClient")
      .then(({ tbSeedSystemAccounts }) => tbSeedSystemAccounts())
      .catch(err =>
        logger.warn("[TigerBeetle] System account seeding failed:: " + (err as Error).message)
      );
    // W13 (2026-12-02): Start Temporal autopay worker (non-fatal on failure).
    import("../temporal/worker")
      .then(({ startAutopayWorker }) => startAutopayWorker())
      .catch(err =>
        logger.warn("[TemporalWorker] Start failed:: " + (err as Error).message)
      );
    // 2026-10-02 (C2-a6-wire, A6): restore the persisted live-chat waiting
    // queue from the Redis sorted set (write-through persisted by
    // agentOperations.enqueueChat/dequeueChat) so waiting customers survive a
    // restart. Idempotent (dedup by sessionId) and safely concurrent with new
    // enqueues, so it can run alongside listen(). On failure: error-level log
    // and CONTINUE serving — the queue degrades to in-memory for new entries
    // (pre-fix behavior); boot must not crash on Redis unavailability.
    import("../lib/agentOperations")
      .then(({ hydrateChatQueue }) => hydrateChatQueue())
      .then(restored => {
        if (restored > 0) {
          logger.info(`[AgentOps] Boot hydration restored ${restored} waiting chat queue entries`);
        }
      })
      .catch(err =>
        logger.error(
          `[AgentOps] Chat queue hydration failed — serving with in-memory queue only:: ${(err as Error).message}`
        )
      );
    // Start Temporal worker for SettlementWorkflow, FloatReplenishmentWorkflow, etc.
    // Runs in-process; in production it can also be a separate Docker container.
    import("../temporal-worker")
      .then(({ startTemporalWorker }) => startTemporalWorker())
      .catch(err =>
        logger.warn("[Temporal] Worker startup skipped (Temporal server not available):: " + (err as Error).message
        )
      );
  });

  // ── Graceful shutdown ─────────────────────────────────────────────────────────
  // OPS-10: SIGTERM/SIGINT handling lives ONLY in server/lib/gracefulShutdown.ts
  // (registered above via setupGracefulShutdown(server)). A second competing
  // handler used to live here with a different timeout and could process.exit
  // before the other path finished draining — removed.

  // SIGHUP — zero-downtime mTLS certificate rotation
  process.on("SIGHUP", () => {
    import("../lib/mtlsAgent.js")
      .then(({ resetMtlsAgent }) => resetMtlsAgent())
      .catch(err => logger.error("[mTLS] SIGHUP reload failed:: " + String(err)));
  });
}


// ── Direct-run guard ───────────────────────────────────────────────────────────
// Importing this module (e.g. from the HTTP E2E test harness, which calls
// createApp() directly) must never bind a port, start background workers, or
// install process-level handlers. Only the real entry point does that.
// This holds for every supported launch mode:
//   - tsx watch server/_core/index.ts   (dev)
//   - node dist/index.js                (production esbuild bundle, ESM)
//   - ts-node / tsx one-shot runs
const isDirectRun =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  // ── Process-level error handlers (must be registered before startServer) ──────
  // These catch any unhandled promise rejections or synchronous throws that escape
  // the Express/tRPC error handlers. Without these, Node.js will crash silently.
  process.on("uncaughtException", (err: Error) => {
    // Use console.error as logger may not be initialized yet
    console.error("[FATAL] Uncaught exception — process will exit:", err);
    // Give logger a chance to flush, then exit with non-zero code
    setTimeout(() => process.exit(1), 500);
  });

  process.on("unhandledRejection", (reason: unknown, promise: Promise<unknown>) => {
    console.error("[FATAL] Unhandled promise rejection:", reason, "at:", promise);
    // Do NOT exit — unhandled rejections in non-critical paths should not crash the server.
    // Log and continue; critical paths use explicit try/catch.
  });

  // A startup failure is FATAL: log and exit non-zero so the process supervisor
  // (Docker/Kubernetes/systemd) restarts or alerts instead of leaving a
  // half-initialised server running (e.g. missing security middleware).
  startServer().catch(err => {
    console.error("[FATAL] Server startup failed:", err);
    process.exit(1);
  });
}

