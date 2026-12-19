import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { PostgresServerProcessBootstrapStore } from "./postgres-server-process-bootstrap-store.js";
import type { DedicatedServerProcessBootstrapProvider } from "./dedicated-server-process-bootstrap-provider.js";
import { runServerProcessBootstrapWorker } from "./server-process-bootstrap-worker-runtime.js";

interface AdapterModule {
  createDedicatedServerProcessBootstrapProvider?: (input: { signal: AbortSignal }) =>
    DedicatedServerProcessBootstrapProvider | Promise<DedicatedServerProcessBootstrapProvider>;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing required environment variable: " + name);
  return value;
}

export async function readRequiredSecret(
  name: "DATABASE_URL" | "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const credentialsDirectory = env.CREDENTIALS_DIRECTORY?.trim();
  if (credentialsDirectory) {
    if (!isAbsolute(credentialsDirectory)) {
      throw new Error("CREDENTIALS_DIRECTORY must be an absolute path.");
    }
    const value = (await readFile(resolve(credentialsDirectory, name), "utf8")).trim();
    if (!value) throw new Error("Missing required systemd credential: " + name);
    return value;
  }
  // Environment fallback supports non-systemd development/test launches.
  // Production systemd units use LoadCredential for both values.
  const value = env[name]?.trim();
  if (!value) throw new Error("Missing required secret: " + name);
  return value;
}

function integer(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim() || String(fallback);
  if (!/^\d+$/.test(raw)) throw new Error(name + " must be an integer.");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(name + " is outside safe bounds.");
  return value;
}

function encryptionKey(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 must be canonical Base64 for 32 bytes.");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value) {
    throw new Error("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 must be canonical Base64 for 32 bytes.");
  }
  return new Uint8Array(decoded);
}

async function loadProvider(modulePath: string, signal: AbortSignal): Promise<DedicatedServerProcessBootstrapProvider> {
  if (!isAbsolute(modulePath)) throw new Error("SERVER_PROCESS_BOOTSTRAP_ADAPTER_MODULE must be an absolute path to trusted code.");
  const loaded = await import(pathToFileURL(modulePath).href) as AdapterModule;
  if (typeof loaded.createDedicatedServerProcessBootstrapProvider !== "function") {
    throw new Error("Trusted adapter module must export createDedicatedServerProcessBootstrapProvider().");
  }
  const provider = await loaded.createDedicatedServerProcessBootstrapProvider({ signal });
  if (!provider || typeof provider.deliverProcessCredentials !== "function" ||
      typeof provider.startDedicatedServer !== "function" || typeof provider.inspectDedicatedServer !== "function") {
    throw new Error("Provider adapter does not implement the process bootstrap contract.");
  }
  return provider;
}

async function main(): Promise<void> {
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let pool: Pool | undefined;
  try {
    const databaseUrl = await readRequiredSecret("DATABASE_URL");
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      throw new Error("DATABASE_URL must use PostgreSQL.");
    }
    const sslRaw = required("DATABASE_SSL").toLowerCase();
    if (sslRaw !== "true" && sslRaw !== "false") throw new Error("DATABASE_SSL must be explicitly true or false.");
    const ca = process.env.DATABASE_SSL_CA?.trim();
    if (ca && sslRaw !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
    const key = encryptionKey(await readRequiredSecret("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"));
    const provider = await loadProvider(required("SERVER_PROCESS_BOOTSTRAP_ADAPTER_MODULE"), abort.signal);
    if (abort.signal.aborted) return;
    pool = new Pool({
      connectionString: databaseUrl,
      max: integer("SERVER_PROCESS_BOOTSTRAP_PG_POOL_MAX", 5, 1, 30),
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      ssl: sslRaw === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
    });
    await pool.query("SELECT 1");
    if (abort.signal.aborted) return;
    await runServerProcessBootstrapWorker({
      bootstrap: new PostgresServerProcessBootstrapStore(pool),
      registrations: new PostgresServerRegistrationStore(pool, key),
      provider,
      config: {
        workerId: randomUUID(),
        pollIntervalMs: integer("SERVER_PROCESS_BOOTSTRAP_POLL_INTERVAL_MS", 5_000, 250, 60_000),
        batchSize: integer("SERVER_PROCESS_BOOTSTRAP_BATCH_SIZE", 5, 1, 50),
        leaseSeconds: integer("SERVER_PROCESS_BOOTSTRAP_LEASE_SECONDS", 120, 15, 900),
        operationTimeoutMs: integer("SERVER_PROCESS_BOOTSTRAP_TIMEOUT_MS", 60_000, 1_000, 300_000),
        maxAttempts: integer("SERVER_PROCESS_BOOTSTRAP_MAX_ATTEMPTS", 12, 1, 100),
      },
      signal: abort.signal,
    });
  } catch {
    if (!abort.signal.aborted) throw new Error("Server process bootstrap worker startup failed.");
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (pool) await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({
      event: "server_process_bootstrap_worker_startup_failed",
      errorCode: "startup_failed",
    }) + "\n");
    process.exitCode = 1;
  });
}
