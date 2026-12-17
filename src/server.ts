import { once } from "node:events";
import { Pool } from "pg";
import { createPostgresApiRuntime } from "./postgres-api-runtime.js";
import { parseServerEnvironment } from "./server-config.js";
import { createTrustedProxyClientKeyResolver } from "./trusted-proxy-client-key.js";

async function main(): Promise<void> {
  const config = parseServerEnvironment(process.env);
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: config.pgStatementTimeoutMs,
    lock_timeout: config.pgLockTimeoutMs,
    idle_in_transaction_session_timeout: config.pgIdleInTransactionTimeoutMs,
    options: "-c transaction_timeout=" + config.pgTransactionTimeoutMs,
    application_name: "psz-api",
    ssl: config.databaseSsl
      ? { rejectUnauthorized: true, ...(config.databaseSslCa ? { ca: config.databaseSslCa } : {}) }
      : false,
  });

  let runtime: Awaited<ReturnType<typeof createPostgresApiRuntime>> | undefined;
  try {
    await pool.query("SELECT 1");
    runtime = await createPostgresApiRuntime({
      pool,
      publicOrigin: config.publicOrigin,
      allowedOrigins: config.allowedOrigins,
      steamPublisherApiKey: config.steamPublisherApiKey,
      steamAppId: config.steamAppId,
      ...(config.appleIdTokenAudience ? { appleIdTokenAudience: config.appleIdTokenAudience } : {}),
      ...(config.appleIdTokenTrustedAudiences ? { appleIdTokenTrustedAudiences: config.appleIdTokenTrustedAudiences } : {}),
      ...(config.appleIdTokenAuthorizedParties ? { appleIdTokenAuthorizedParties: config.appleIdTokenAuthorizedParties } : {}),
      ...(config.googleIdTokenAudience ? { googleIdTokenAudience: config.googleIdTokenAudience } : {}),
      ...(config.googleIdTokenTrustedAudiences ? { googleIdTokenTrustedAudiences: config.googleIdTokenTrustedAudiences } : {}),
      ...(config.googleIdTokenAuthorizedParties ? { googleIdTokenAuthorizedParties: config.googleIdTokenAuthorizedParties } : {}),
      sessionBindingPepper: config.sessionBindingPepper,
      csrfSecret: config.csrfSecret,
      steamRateLimitPepper: config.steamRateLimitPepper,
      sessionRateLimitPepper: config.sessionRateLimitPepper,
      accountLinkRateLimitPepper: config.accountLinkRateLimitPepper,
      admissionGrantPrivateKeyPem: config.admissionGrantPrivateKeyPem,
      admissionGrantKeyId: config.admissionGrantKeyId,
      admissionGrantIssuer: config.admissionGrantIssuer,
      admissionGrantAudience: config.admissionGrantAudience,
      admissionGrantLifetimeSeconds: config.admissionGrantLifetimeSeconds,
      admissionProtocolVersion: config.admissionProtocolVersion,
      admissionTokenEncryptionKey: config.admissionTokenEncryptionKey,
      matchmakerServiceKeyId: config.matchmakerServiceKeyId,
      matchmakerServiceSecret: config.matchmakerServiceSecret,
      ...(config.serverOrchestratorServiceKeyId && config.serverOrchestratorServiceSecret ? {
        serverOrchestratorServiceKeyId: config.serverOrchestratorServiceKeyId,
        serverOrchestratorServiceSecret: config.serverOrchestratorServiceSecret,
      } : {}),
      ...(config.serverRegistrationServiceKeyId && config.serverRegistrationServiceSecret ? {
        serverRegistrationServiceKeyId: config.serverRegistrationServiceKeyId,
        serverRegistrationServiceSecret: config.serverRegistrationServiceSecret,
      } : {}),
      serverHeartbeatMaxAgeSeconds: config.serverHeartbeatMaxAgeSeconds,
      serverProvisioningTimeoutSeconds: config.serverProvisioningTimeoutSeconds,
      dedicatedServerServiceKeys: config.dedicatedServerServiceKeys,
      getTrustedClientKey: createTrustedProxyClientKeyResolver(config.trustedProxyIps),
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
