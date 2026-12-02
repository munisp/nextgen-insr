/**
 * pgliteServer.w19.mjs — W19-specific PGlite wire-protocol server.
 *
 * Isolated from tests/integration/setup/pgliteServer.mjs (shared infra).
 * Spawned by w19PartnerNetworks.test.ts beforeAll.
 *
 * Prints "PGLITE_READY" to stdout once listening.
 */
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

process.env.TZ = "UTC";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PGLITE_PORT ?? 54329);

const db = new PGlite();
await db.waitReady;

const server = new PGLiteSocketServer({
  db,
  host: HOST,
  port: PORT,
  maxConnections: Number(process.env.PGLITE_MAX_CONNECTIONS ?? 10),
});

await server.start();
console.log("PGLITE_READY");

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await server.stop(); } catch { /* ignore */ }
  try { await db.close(); } catch { /* ignore */ }
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("disconnect", shutdown);
