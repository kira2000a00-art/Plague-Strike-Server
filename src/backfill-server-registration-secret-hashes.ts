import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { requiredCredentialOrEnvironment } from "./systemd-credential.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing required environment variable: " + name);
  return value;
}

function parseEncryptionKey(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 must be canonical Base64 for 32 bytes.");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value) {
    throw new Error("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 must be canonical Base64 for 32 bytes.");
  }
  return new Uint8Array(decoded);
}

/**
 * One-time maintenance command. Run with a trusted database role that can
 * SELECT ciphertext and UPDATE only the two digest columns. This command does
 * not print, return, or transmit plaintext credentials.
 */
async function main(): Promise<void> {
  const databaseUrl = requiredCredentialOrEnvironment(process.env, "DATABASE_URL");
  const parsed = new URL(databaseUrl);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use PostgreSQL.");
  }
  const sslRaw = required("DATABASE_SSL").toLowerCase();
  if (sslRaw !== "true" && sslRaw !== "false") {
    throw new Error("DATABASE_SSL must be explicitly true or false.");
  }
  const ca = process.env.DATABASE_SSL_CA?.trim();
  if (ca && sslRaw !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
  const key = parseEncryptionKey(requiredCredentialOrEnvironment(process.env, "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"));
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    ssl: sslRaw === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
    application_name: "psz-registration-secret-hash-backfill",
  });
  try {
    await pool.query("SELECT 1");
    const store = new PostgresServerRegistrationStore(pool, key);
    let total = 0;
    while (true) {
      const processed = await store.backfillSecretHashes(100);
      total += processed;
      if (processed === 0) break;
    }
    const remaining = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM server_registration_outbox " +
      "WHERE heartbeat_token_hash IS NULL OR admission_credential_hash IS NULL",
    );
    if (remaining.rows[0]?.count !== "0") {
      throw new Error("Secret hash backfill is incomplete; rows may be locked or require investigation. Rerun after resolving the condition.");
    }
    process.stdout.write(JSON.stringify({
      event: "server_registration_secret_hash_backfill_completed",
      rowsUpdated: total,
      rowsMissingHashes: 0,
    }) + "\n");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({
      event: "server_registration_secret_hash_backfill_failed",
      errorCode: "backfill_failed",
    }) + "\n");
    process.exitCode = 1;
  });
}
