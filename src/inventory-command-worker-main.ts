import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
  const databaseUrl = requiredCredentialOrEnvironment(process.env, "DATABASE_URL");
  const serviceSecret = requiredCredentialOrEnvironment(process.env, "INVENTORY_SERVICE_SECRET");
  const environment = parseInventoryCommandWorkerEnvironment(process.env, { databaseUrl, serviceSecret });
  const pool = new Pool({
    connectionString: environment.databaseUrl,
    max: environment.poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ssl: environment.databaseSsl
      ? { rejectUnauthorized: true, ...(environment.databaseSslCa ? { ca: environment.databaseSslCa } : {}) }
      : false,
  });
  let server: ReturnType<typeof createInventoryCommandHttpServer> | undefined;
  let closing = false;

  try {
    await pool.query("SELECT 1");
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

    await new Promise<void>((resolveListen, reject) => {
      server!.once("error", reject);
      server!.listen(environment.port, environment.host, () => {
        server!.removeListener("error", reject);
        resolveListen();
      });
    });
    process.stdout.write(JSON.stringify({
      event: "inventory_command_worker_started",
      host: environment.host,
      port: environment.port,
    }) + String.fromCharCode(10));

    const shutdown = async (signal: string) => {
      if (closing) return;
      closing = true;
      process.stdout.write(JSON.stringify({ event: "inventory_command_worker_shutdown", signal }) + String.fromCharCode(10));
      await new Promise<void>((resolveClose, reject) => {
        server!.close(error => error ? reject(error) : resolveClose());
      });
      await pool.end();
    };
    process.once("SIGINT", () => { void shutdown("SIGINT").catch(() => { process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void shutdown("SIGTERM").catch(() => { process.exitCode = 1; }); });
  } catch (error) {
    if (server?.listening) await new Promise<void>(resolveClose => server!.close(() => resolveClose()));
    await pool.end().catch(() => undefined);
    throw error;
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
