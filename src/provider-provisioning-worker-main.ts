import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import type { DedicatedServerProvisioningProvider } from "./dedicated-server-provisioning-provider.js";
import { runProviderProvisioningWorker } from "./provider-provisioning-worker-runtime.js";
import { requiredCredentialOrEnvironment } from "./systemd-credential.js";

interface AdapterModule {
  createDedicatedServerProvisioningProvider?: (input: { signal: AbortSignal }) =>
    DedicatedServerProvisioningProvider | Promise<DedicatedServerProvisioningProvider>;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing required environment variable: " + name);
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

async function loadProvider(modulePath: string, signal: AbortSignal): Promise<DedicatedServerProvisioningProvider> {
  if (!isAbsolute(modulePath)) throw new Error("PROVIDER_WORKER_ADAPTER_MODULE must be an absolute path to trusted code.");
  const loaded = await import(pathToFileURL(modulePath).href) as AdapterModule;
  if (typeof loaded.createDedicatedServerProvisioningProvider !== "function") {
    throw new Error("Trusted adapter module must export createDedicatedServerProvisioningProvider().");
  }
  const provider = await loaded.createDedicatedServerProvisioningProvider({ signal });
  if (!provider || typeof provider.findServerByProvisioningOperationId !== "function" ||
      typeof provider.createServer !== "function" || typeof provider.inspectServer !== "function") {
    throw new Error("Provider adapter does not implement the required provisioning contract.");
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
    const databaseUrl = requiredCredentialOrEnvironment(process.env, "DATABASE_URL");
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("DATABASE_URL must use PostgreSQL.");
    const sslRaw = required("DATABASE_SSL").toLowerCase();
    if (sslRaw !== "true" && sslRaw !== "false") throw new Error("DATABASE_SSL must be explicitly true or false.");
    const ca = process.env.DATABASE_SSL_CA?.trim();
    if (ca && sslRaw !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
    const key = encryptionKey(requiredCredentialOrEnvironment(process.env, "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"));
    const adapterPath = required("PROVIDER_WORKER_ADAPTER_MODULE");
    const provider = await loadProvider(adapterPath, abort.signal);
    if (abort.signal.aborted) return;
    pool = new Pool({
      connectionString: databaseUrl,
      max: integer("PROVIDER_PROVISIONING_PG_POOL_MAX", 5, 1, 30),
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      ssl: sslRaw === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
    });
    await pool.query("SELECT 1");
    if (abort.signal.aborted) return;
    await runProviderProvisioningWorker({
      provisioning: new PostgresProviderProvisioningStore(pool),
      registrations: new PostgresServerRegistrationStore(pool, key),
      provider,
      config: {
        workerId: randomUUID(),
        pollIntervalMs: integer("PROVIDER_PROVISIONING_POLL_INTERVAL_MS", 5_000, 250, 60_000),
        batchSize: integer("PROVIDER_PROVISIONING_BATCH_SIZE", 5, 1, 50),
        leaseSeconds: integer("PROVIDER_PROVISIONING_LEASE_SECONDS", 120, 15, 900),
        operationTimeoutMs: integer("PROVIDER_PROVISIONING_TIMEOUT_MS", 60_000, 1_000, 300_000),
        maxAttempts: integer("PROVIDER_PROVISIONING_MAX_ATTEMPTS", 12, 1, 100),
      },
      signal: abort.signal,
    });
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (pool) await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({ event: "provider_provisioning_worker_startup_failed", errorCode: "startup_failed" }) + "\n");
    process.exitCode = 1;
  });
}
