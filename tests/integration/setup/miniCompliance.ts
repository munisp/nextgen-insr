/**
 * miniCompliance.ts — protocol-faithful in-process sanctions/PEP screening
 * stub for integration tests (2026-12-01, T-W7A-5).
 *
 * LOCAL TEST FALLBACK ONLY — mirrors the miniRedis / miniTigerBeetle
 * precedent. It implements the exact HTTP contract
 * server/lib/complianceScreening.ts consumes from an external screening
 * provider (POST /v1/screen, Bearer auth, {match_found, match_type, score,
 * matched_entity, reference_id} response shape) so W7-A's
 * screenIndividualStrict() has a REAL endpoint to screen against in the
 * integration suite. Without it, no test run has a screening source and
 * every KYC verification would honestly pend "unavailable".
 *
 * It behaves like a real screening service with an ADMIN-MANAGED watchlist:
 * names are added/cleared over HTTP control endpoints (workers cannot reach
 * in-process state — globalSetup spawns this in the main vitest process and
 * tests drive it over loopback HTTP, never by in-process mocking):
 *
 *   POST /v1/screen    Authorization: Bearer mini-compliance-key
 *                      → {match_found:false, score:0, reference_id} for
 *                        unlisted names; {match_found:true, match_type:
 *                        "sanctions", score:97, matched_entity:{...}} for
 *                        watchlisted names (case-insensitive exact match).
 *   POST /__control    {action:"add", name} | {action:"clear"} |
 *                      {action:"mode", mode:"ok"|"down"}  ("down" → /v1/screen
 *                      answers HTTP 500, i.e. provider outage)
 *   GET  /__sdn.csv    → an empty CSV ("# mini SDN") so OFAC_SDN_URL can
 *                        point here deterministically instead of treasury.gov.
 *
 * HONESTY BOUNDARIES: this is NOT a real sanctions list and NOT ComplyAdvantage;
 * state is in-process memory that dies with the test run. It exists so the
 * fail-closed screening wiring has a REAL HTTP boundary in tests.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface MiniCompliance {
  url: string;
  apiKey: string;
  stop: () => Promise<void>;
}

const API_KEY = "mini-compliance-key";

export async function startMiniCompliance(port = 17072): Promise<MiniCompliance> {
  const watchlist = new Set<string>();
  let mode: "ok" | "down" = "ok";

  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/";

    if (req.method === "GET" && url === "/__sdn.csv") {
      res.writeHead(200, { "Content-Type": "text/csv" });
      res.end("# mini SDN — intentionally empty test list\n");
      return;
    }

    if (req.method === "POST" && url === "/__control") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { action?: string; name?: string; mode?: string };
          if (parsed.action === "add" && typeof parsed.name === "string") {
            watchlist.add(parsed.name.trim().toLowerCase());
          } else if (parsed.action === "clear") {
            watchlist.clear();
          } else if (parsed.action === "mode" && (parsed.mode === "ok" || parsed.mode === "down")) {
            mode = parsed.mode;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, listed: watchlist.size, mode }));
        } catch {
          res.writeHead(400).end(JSON.stringify({ error: "bad control payload" }));
        }
      });
      return;
    }

    if (req.method === "POST" && url === "/v1/screen") {
      if (req.headers.authorization !== `Bearer ${API_KEY}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (mode === "down") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "mini-compliance forced outage" }));
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let name = "";
        try {
          name = String((JSON.parse(body) as { name?: unknown }).name ?? "");
        } catch {
          // malformed body screens as no-match below
        }
        const listed = watchlist.has(name.trim().toLowerCase());
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            listed
              ? {
                  match_found: true,
                  match_type: "sanctions",
                  score: 97,
                  matched_entity: {
                    name,
                    list_source: "MINI-WATCHLIST",
                    details: "name present on the mini-compliance test watchlist",
                  },
                  reference_id: `mini-${Date.now()}`,
                }
              : { match_found: false, score: 0, reference_id: `mini-${Date.now()}` },
          ),
        );
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `mini-compliance: no route ${req.method} ${url}` }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    apiKey: API_KEY,
    stop: () => new Promise((r) => server.close(() => r())),
  };
}
