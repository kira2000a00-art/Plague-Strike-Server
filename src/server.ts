import { once } from "node:events";
import { Pool } from "pg";
import { createPostgresApiRuntime } from "./postgres-api-runtime.js";
import { parseServerEnvironment } from "./server-config.js";

async function main(): Promise<void> {
  const config = parseServerEnvironment(process.env);
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ssl: config.databaseSsl
      ? { rejectUnauthorized: true, ...(config.databaseSslCa ? { ca: config.databaseSslCa } : {}) }
      : false,
  });

  let runtime: ReturnType<typeof createPostgresApiRuntime> | undefined;
  try {
    await pool.query("SELECT 1");
    runtime = createPostgresApiRuntime({
      pool,
      publicOrigin: config.publicOrigin,
      allowedOrigins: config.allowedOrigins,
      steamPublisherApiKey: config.steamPublisherApiKey,
      steamAppId: config.steamAppId,
      sessionBindingPepper: config.sessionBindingPepper,
      csrfSecret: config.csrfSecret,
      steamRateLimitPepper: config.steamRateLimitPepper,
      sessionRateLimitPepper: config.sessionRateLimitPepper,
      accountLinkRateLimitPepper: config.accountLinkRateLimitPepper,
      // Deliberately use the TCP peer address only. Forwarded headers are not trusted.
      // Deployments behind a proxy must replace this resolver with a validated proxy-chain policy.
      getTrustedClientKey: (_request, socket) => socket.remoteAddress ?? "",
    });

    runtime.server.listen(config.port, config.host);
    await once(runtime.server, "listening");
    process.stdout.write(`Plague-Strike API listening on ${config.host}:${config.port}\n`);

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stdout.write(`Received ${signal}; shutting down.\n`);
      try {
        await new Promise<void>((resolve, reject) => {
          runtime!.server.close(error => error ? reject(error) : resolve());
        });
      } finally {
        await pool.end();
      }
    };
    process.once("SIGINT", () => { void shutdown("SIGINT").catch(error => { process.stderr.write(`Shutdown failed: ${String(error)}\n`); process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void shutdown("SIGTERM").catch(error => { process.stderr.write(`Shutdown failed: ${String(error)}\n`); process.exitCode = 1; }); });
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

main().catch(error => {
  process.stderr.write(`Plague-Strike API startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
