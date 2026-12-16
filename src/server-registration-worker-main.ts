import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { createServerRegistrationHttpApi } from "./server-registration-http-api.js";
import { runServerRegistrationWorker } from "./server-registration-worker-runtime.js";
import { requiredCredentialOrEnvironment } from "./systemd-credential.js";

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}
function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const value = env[name]?.trim() || String(fallback);
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} is outside safe bounds.`);
  return parsed;
}
function parseEncryptionKey(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 must be a canonical Base64 32-byte key.");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value) throw new Error("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 must be a canonical Base64 32-byte key.");
  return new Uint8Array(decoded);
}
function exactHttpsOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("SERVER_REGISTRATION_API_ORIGIN must be a valid HTTPS origin."); }
  if (url.protocol !== "https:" || url.origin !== value || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("SERVER_REGISTRATION_API_ORIGIN must be an exact HTTPS origin.");
  }
  return value;
}

async function main(): Promise<void> {
  const databaseUrl = requiredCredentialOrEnvironment(process.env, "DATABASE_URL");
  const database = new URL(databaseUrl);
  if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") throw new Error("DATABASE_URL must be a PostgreSQL URL.");
  const sslValue = required(process.env, "DATABASE_SSL").toLowerCase();
  if (sslValue !== "true" && sslValue !== "false") throw new Error("DATABASE_SSL must be true or false.");
  const ca = process.env.DATABASE_SSL_CA?.trim();
  if (ca && sslValue !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
  const keyId = required(process.env, "SERVER_ORCHESTRATOR_SERVICE_KEY_ID");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw new Error("SERVER_ORCHESTRATOR_SERVICE_KEY_ID is invalid.");
  const secret = requiredCredentialOrEnvironment(process.env, "SERVER_ORCHESTRATOR_SERVICE_SECRET");
  if (Buffer.byteLength(secret, "utf8") < 32) throw new Error("SERVER_ORCHESTRATOR_SERVICE_SECRET must contain at least 32 bytes.");
  const encryptionKey = parseEncryptionKey(requiredCredentialOrEnvironment(process.env, "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"));
  const apiOrigin = exactHttpsOrigin(required(process.env, "SERVER_REGISTRATION_API_ORIGIN"));
  const pool = new Pool({
    connectionString: databaseUrl, max: integer(process.env, "SERVER_REGISTRATION_PG_POOL_MAX", 5, 1, 30),
    connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000,
    ssl: sslValue === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
  });
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await pool.query("SELECT 1");
    await runServerRegistrationWorker({
      store: new PostgresServerRegistrationStore(pool, encryptionKey),
      api: createServerRegistrationHttpApi({ apiOrigin, keyId, secret }),
      workerRegistry: new PostgresProviderWorkerRegistry(pool),
      config: {
        workerId: randomUUID(),
        pollIntervalMs: integer(process.env, "SERVER_REGISTRATION_POLL_INTERVAL_MS", 1000, 250, 60_000),
        batchSize: integer(process.env, "SERVER_REGISTRATION_BATCH_SIZE", 5, 1, 100),
        leaseSeconds: integer(process.env, "SERVER_REGISTRATION_LEASE_SECONDS", 90, 10, 900),
        operationTimeoutMs: integer(process.env, "SERVER_REGISTRATION_TIMEOUT_MS", 30_000, 1_000, 300_000),
        maxAttempts: integer(process.env, "SERVER_REGISTRATION_MAX_ATTEMPTS", 12, 1, 100),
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
    process.stderr.write(JSON.stringify({ event: "server_registration_worker_startup_failed", errorCode: "startup_failed" }) + "\n");
    process.exitCode = 1;
  });
}
