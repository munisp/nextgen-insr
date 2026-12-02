import { defineConfig } from "drizzle-kit";
const connectionString = process.env.POSTGRES_URL || process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error(
    "POSTGRES_URL or DATABASE_URL is required to run drizzle commands"
  );
}
export default defineConfig({
  // 2026-12-03 W21: include schema.enhancements.ts — outbox_messages,
  // saga_instances, event_store, idempotency_keys etc. lived ONLY there and
  // were never pushed by drizzle-kit (production gap: nothing created
  // outbox_messages; W21's transactional outbox exposed it as 42P01).
  // Verified zero table-name overlap with schema.ts (247 vs 13 tables) —
  // purely additive, no destructive diff surface.
  schema: ["./drizzle/schema.ts", "./drizzle/schema.enhancements.ts"],
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: connectionString,
  },
});
