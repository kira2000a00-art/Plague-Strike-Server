import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { Pool } from "pg";
import { PostgresPlayerInventoryStore } from "./postgres-player-inventory-store.js";
import { PostgresServiceRequestNonceStore } from "./postgres-service-request-nonce-store.js";
import { createPlayerInventoryCommandGateway } from "./player-inventory-command-gateway.js";
import { createServiceRequestAuthenticator } from "./service-request-auth.js";
import { createInventoryCommandHttpServer } from "./inventory-command-http-server.js";
import {
  inventoryWorkerPrincipalPolicy,
  parseInventoryCommandWorkerEnvironment,
} from "./inventory-command-worker-config.js";
import { requiredCredentialOrEnvironment } from "./systemd-credential.js";

async function main(): Promise<void> {
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let pool: Pool | undefined;
  let server: ReturnType<typeof createInventoryCommandHttpServer> | undefined;

  try {
    const databaseUrl = requiredCredentialOrEnvironment(process.env, "DATABASE_URL");
    const serviceSecret = requiredCredentialOrEnvironment(process.env, "INVENTORY_SERVICE_SECRET");
    const environment = parseInventoryCommandWorkerEnvironment(process.env, { databaseUrl, serviceSecret });
    if (abort.signal.aborted) return;

    pool = new Pool({
      connectionString: environment.databaseUrl,
      max: environment.poolMax,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      statement_timeout: environment.statementTimeoutMs,
      lock_timeout: environment.lockTimeoutMs,
      idle_in_transaction_session_timeout: environment.idleInTransactionTimeoutMs,
      application_name: "psz-inventory-worker",
      options: "-c transaction_timeout=" + environment.transactionTimeoutMs,
      ssl: environment.databaseSsl
        ? { rejectUnauthorized: true, ...(environment.databaseSslCa ? { ca: environment.databaseSslCa } : {}) }
        : false,
    });
    await pool.query("SELECT 1");
    if (abort.signal.aborted) return;

    const nonceStore = new PostgresServiceRequestNonceStore(pool);
    const authenticator = createServiceRequestAuthenticator({
      keys: {
        [environment.serviceKeyId]: {
          secret: environment.serviceSecret,
          principalId: environment.principalId,
          permissions: [
            "inventory:command",
            ...environment.grantOrigins.map(origin => "inventory:grant:" + origin),
          ],
        },
      },
      nonceStore,
      clockSkewSeconds: 30,
    });
    const gateway = createPlayerInventoryCommandGateway({
      authenticator,
      store: new PostgresPlayerInventoryStore(pool),
      principalPolicies: inventoryWorkerPrincipalPolicy(environment),
    });
    server = createInventoryCommandHttpServer({ gateway });
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    server.keepAliveTimeout = 2_000;
    server.maxHeadersCount = 16;
    server.maxConnections = 64;

    server.listen(environment.port, environment.host);
    await once(server, "listening");
    if (abort.signal.aborted) return;
    process.stdout.write(JSON.stringify({
      event: "inventory_command_worker_started",
      host: environment.host,
      port: environment.port,
    }) + String.fromCharCode(10));

    await new Promise<void>(resolveWait => {
      if (abort.signal.aborted) return resolveWait();
      abort.signal.addEventListener("abort", () => resolveWait(), { once: true });
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (server?.listening) {
      await new Promise<void>((resolveClose, reject) => {
        server!.close(error => error ? reject(error) : resolveClose());
      });
    }
    if (pool) await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({
      event: "inventory_command_worker_startup_failed",
      errorCode: "startup_failed",
    }) + String.fromCharCode(10));
    process.exitCode = 1;
  });
}
