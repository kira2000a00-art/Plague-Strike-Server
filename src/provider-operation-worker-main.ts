import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";
import type { DedicatedServerProviderAdapter } from "./provider-operation-worker.js";
import {
  parseProviderOperationWorkerEnvironment,
  toWorkerRuntimeConfig,
} from "./provider-operation-worker-config.js";
import { runProviderOperationWorker } from "./provider-operation-worker-runtime.js";

interface ProviderAdapterModule {
  createDedicatedServerProviderAdapter?: () => DedicatedServerProviderAdapter | Promise<DedicatedServerProviderAdapter>;
}

async function loadProviderAdapter(modulePath: string): Promise<DedicatedServerProviderAdapter> {
  const loaded = await import(pathToFileURL(modulePath).href) as ProviderAdapterModule;
  if (typeof loaded.createDedicatedServerProviderAdapter !== "function") {
    throw new Error("Provider adapter module must export createDedicatedServerProviderAdapter().");
  }
  const adapter = await loaded.createDedicatedServerProviderAdapter();
  if (!adapter || typeof adapter.terminateServer !== "function") {
    throw new Error("Provider adapter does not implement terminateServer().");
  }
  return adapter;
}

async function main(): Promise<void> {
  const environment = parseProviderOperationWorkerEnvironment(process.env);
  const provider = await loadProviderAdapter(environment.adapterModulePath);
  const pool = new Pool({
    connectionString: environment.databaseUrl,
    max: environment.poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ssl: environment.databaseSsl
      ? { rejectUnauthorized: true, ...(environment.databaseSslCa ? { ca: environment.databaseSslCa } : {}) }
      : false,
  });
  const abort = new AbortController();
  const onSignal = (signal: string) => {
    if (abort.signal.aborted) return;
    process.stdout.write(JSON.stringify({ event: "provider_worker_shutdown_requested", signal }) + "\n");
    abort.abort();
  };

  try {
    await pool.query("SELECT 1");
    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));
    const store = new PostgresProviderOperationStore(pool);
    await runProviderOperationWorker({
      store,
      provider,
      config: toWorkerRuntimeConfig(PostgresProviderOperationStore.createWorkerId(), environment),
      signal: abort.signal,
    });
  } finally {
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
    await pool.end();
  }
}

main().catch(error => {
  const message = error instanceof Error ? error.message : "unknown_startup_error";
  process.stderr.write(JSON.stringify({
    event: "provider_worker_startup_failed",
    error: message.slice(0, 240),
  }) + "\n");
  process.exitCode = 1;
});
