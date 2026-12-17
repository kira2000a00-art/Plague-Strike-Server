import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";
import { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";
import type { DedicatedServerProviderAdapter } from "./provider-operation-worker.js";
import {
  parseProviderOperationWorkerEnvironment,
  toWorkerRuntimeConfig,
} from "./provider-operation-worker-config.js";
import { runProviderOperationWorker } from "./provider-operation-worker-runtime.js";
import { requiredCredentialOrEnvironment } from "./systemd-credential.js";

interface ProviderAdapterModule {
  createDedicatedServerProviderAdapter?: (input: { signal: AbortSignal }) =>
    DedicatedServerProviderAdapter | Promise<DedicatedServerProviderAdapter>;
}

async function loadProviderAdapter(modulePath: string, signal: AbortSignal): Promise<DedicatedServerProviderAdapter> {
  const loaded = await import(pathToFileURL(modulePath).href) as ProviderAdapterModule;
  if (typeof loaded.createDedicatedServerProviderAdapter !== "function") {
    throw new Error("Provider adapter module must export createDedicatedServerProviderAdapter().");
  }
  const adapter = await loaded.createDedicatedServerProviderAdapter({ signal });
  if (!adapter || typeof adapter.terminateServer !== "function") {
    throw new Error("Provider adapter does not implement terminateServer().");
  }
  return adapter;
}

/** Installs shutdown handlers before any asynchronous worker startup work begins. */
export function installProviderWorkerShutdownHandlers(
  controller: AbortController,
  writeLog: (entry: Record<string, string>) => void = entry =>
    process.stdout.write(JSON.stringify(entry) + String.fromCharCode(10)),
): () => void {
  const onSignal = (signal: string) => {
    if (controller.signal.aborted) return;
    writeLog({ event: "provider_worker_shutdown_requested", signal });
    controller.abort();
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  return () => {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  };
}

async function main(): Promise<void> {
  const abort = new AbortController();
  const removeShutdownHandlers = installProviderWorkerShutdownHandlers(abort);
  let pool: Pool | undefined;

  try {
    const environment = parseProviderOperationWorkerEnvironment({
      ...process.env,
      DATABASE_URL: requiredCredentialOrEnvironment(process.env, "DATABASE_URL"),
    });
    if (abort.signal.aborted) return;

    const provider = await loadProviderAdapter(environment.adapterModulePath, abort.signal);
    if (abort.signal.aborted) return;

    pool = new Pool({
      connectionString: environment.databaseUrl,
      max: environment.poolMax,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      ssl: environment.databaseSsl
        ? { rejectUnauthorized: true, ...(environment.databaseSslCa ? { ca: environment.databaseSslCa } : {}) }
        : false,
    });

    await pool.query("SELECT 1");
    if (abort.signal.aborted) return;

    const store = new PostgresProviderOperationStore(pool);
    const workerRegistry = new PostgresProviderWorkerRegistry(pool);
    await runProviderOperationWorker({
      store,
      workerRegistry,
      provider,
      config: toWorkerRuntimeConfig(PostgresProviderOperationStore.createWorkerId(), environment),
      signal: abort.signal,
    });
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    removeShutdownHandlers();
    if (pool) await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({
      event: "provider_worker_startup_failed",
      errorCode: "startup_failed",
    }) + String.fromCharCode(10));
    process.exitCode = 1;
  });
}
