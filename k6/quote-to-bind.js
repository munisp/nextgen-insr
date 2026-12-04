/**
 * k6 load test — quote-to-bind journey (W36, 2026-12-04)
 *
 * Measures the full revenue path: public estimate (ratingEngine) and, when
 * seeded credentials are provided, the authenticated quote -> bind mutation.
 *
 * Thresholds are the Premier Position p95 floor: estimate p95 < 800ms,
 * bind p95 < 2000ms. FAILING the threshold = fail the run (exit non-zero),
 * so the nightly workflow is a real gate, not a report.
 *
 * Run:
 *   k6 run --env BASE_URL=http://localhost:3000 k6/quote-to-bind.js
 *   # authenticated bind leg additionally needs:
 *   #   --env TEST_EMAIL=... --env TEST_PASSWORD=... --env TEST_PRODUCT=...
 * If TEST_EMAIL/TEST_PASSWORD are absent, the bind leg is skipped with a
 * loud console warning — never silently green.
 */
import http from "k6/http";
import { group, sleep, check as chk } from "k6";
import { Trend, Rate, Counter } from "k6/metrics";

const estimateDuration = new Trend("quote_estimate_duration_ms", true);
const bindDuration = new Trend("bind_duration_ms", true);
const errors = new Rate("quote_to_bind_errors");
const completed = new Counter("quote_to_bind_completed");

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const PRODUCT = __ENV.TEST_PRODUCT || "MOTOR_COMPREHENSIVE";
const HAS_CREDS = Boolean(__ENV.TEST_EMAIL && __ENV.TEST_PASSWORD);

export const options = {
  scenarios: {
    // Steady state matching the docs' peak-traffic requirement
    quote_steady: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "1m", target: 50 },
        { duration: "4m", target: 50 },
        { duration: "1m", target: 100 },
        { duration: "2m", target: 100 },
        { duration: "30s", target: 0 },
      ],
    },
  },
  thresholds: {
    // Premiere Position non-functional floor: quote-to-bind p95.
    "quote_estimate_duration_ms": ["p(95)<800"],
    "bind_duration_ms": ["p(95)<2000"],
    "quote_to_bind_errors": ["rate<0.01"],
    "http_req_failed": ["rate<0.01"],
  },
};

function estimatePayload() {
  return {
    productCode: PRODUCT,
    riskInputs: {
      sumInsured: 5000000 + Math.floor(Math.random() * 10000000),
      age: 25 + Math.floor(Math.random() * 30),
      location: "lagos",
    },
  };
}

function trpcCall(path, payload, headers) {
  // tRPC over POST with JSON body {json: input}
  const res = http.post(
    `${BASE}/api/trpc/${path}`,
    JSON.stringify({ json: payload }),
    { headers: { "Content-Type": "application/json", ...headers } }
  );
  return res;
}

export default function () {
  group("estimate", () => {
    const res = trpcCall("publicAdvisor.estimate", estimatePayload());
    estimateDuration.add(res.timings.duration);
    const ok = chk(res, {
      "estimate 200": (r) => r.status === 200,
      "estimate has premiumKobo": (r) => {
        try { return JSON.parse(r.body).result.data.json.premiumKobo > 0; }
        catch { return false; }
      },
    });
    errors.add(!ok);
  });

  if (HAS_CREDS) {
    group("quote-to-bind", () => {
      // Login once per VU iteration, then bind the quote just estimated.
      const login = http.post(
        `${BASE}/api/trpc/auth.login`,
        JSON.stringify({ json: { email: __ENV.TEST_EMAIL, password: __ENV.TEST_PASSWORD } }),
        { headers: { "Content-Type": "application/json" } }
      );
      if (!chk(login, { "login 200": (r) => r.status === 200 })) {
        errors.add(true);
        return;
      }
      const token = (() => {
        try { return JSON.parse(login.body).result.data.json.token; } catch { return null; }
      })();
      if (!token) { errors.add(true); return; }
      const auth = { Authorization: `Bearer ${token}` };
      const res = trpcCall(
        "memberCheckout.bindQuoteForCheckout",
        { productCode: PRODUCT, riskInputs: estimatePayload().riskInputs },
        auth
      );
      bindDuration.add(res.timings.duration);
      const ok = chk(res, { "bind 200": (r) => r.status === 200 });
      errors.add(!ok);
      if (ok) completed.add(1);
    });
  } else {
    console.warn(
      "WARNING: TEST_EMAIL/TEST_PASSWORD not set — bind leg SKIPPED. " +
      "The p95 bind threshold is unmeasured this run. Seed a load-test account " +
      "before relying on results (honest-skip, never silently green)."
    );
  }

  sleep(0.5);
}
