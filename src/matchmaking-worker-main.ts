import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import { runMatchmakingWorker } from "./matchmaking-worker-runtime.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing required environment variable: " + name);
  return value;
}
function integer(name: string, fallback: number, min: number, max: number): number {
  const value = process.env[name]?.trim() || String(fallback);
  if (!/^\d+$/.test(value)) throw new Error(name + " must be an integer.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(name + " is outside safe bounds.");
  return parsed;
}
async function main(): Promise<void> {
  const databaseUrl = required("DATABASE_URL");
  const database = new URL(databaseUrl);
  if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") throw new Error("DATABASE_URL must be a PostgreSQL URL.");
  const sslValue = required("DATABASE_SSL").toLowerCase();
  if (sslValue !== "true" && sslValue !== "false") throw new Error("DATABASE_SSL must be true or false.");
  const ca = process.env.DATABASE_SSL_CA?.trim();
  if (ca && sslValue !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
  const pool = new Pool({
    connectionString: databaseUrl,
    max: integer("MATCHMAKING_PG_POOL_MAX", 5, 1, 30),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ssl: sslValue === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
  });
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await pool.query("SELECT 1");
    await runMatchmakingWorker({
      store: new PostgresMatchmakingMatchStore(pool),
      allocator: new PostgresMatchAllocationStore(pool, integer("MATCHMAKING_HEARTBEAT_MAX_AGE_SECONDS", 30, 5, 3600)),
      config: {
        workerId: randomUUID(),
        pollIntervalMs: integer("MATCHMAKING_POLL_INTERVAL_MS", 1000, 250, 60_000),
        batchSize: integer("MATCHMAKING_BATCH_SIZE", 10, 1, 100),
        leaseSeconds: integer("MATCHMAKING_LEASE_SECONDS", 60, 10, 900),
        maxAttempts: integer("MATCHMAKING_MAX_ATTEMPTS", 12, 1, 100),
      },
      signal: abort.signal,
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await pool.end();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({ event: "matchmaking_worker_startup_failed", errorCode: "startup_failed" }) + "\n");
    process.exitCode = 1;
  });
}
