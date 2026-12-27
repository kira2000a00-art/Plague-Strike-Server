import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { PostgresServerCredentialRotationWorkerStore } from "./postgres-server-credential-rotation-worker-store.js";
import { runCredentialRotationWorker } from "./server-credential-rotation-worker-runtime.js";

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
function parseKek(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error("SERVER_CREDENTIAL_ROTATION_OPERATIONAL_KEK_BASE64 must be canonical Base64 for 32 bytes.");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value) {
    throw new Error("SERVER_CREDENTIAL_ROTATION_OPERATIONAL_KEK_BASE64 must be canonical Base64 for 32 bytes.");
  }
  return new Uint8Array(decoded);
}
async function main(): Promise<void> {
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let pool: Pool | undefined;
  let operationalKek: Uint8Array | undefined;
  try {
    const databaseUrl = required("DATABASE_URL");
    const database = new URL(databaseUrl);
    if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") {
      throw new Error("DATABASE_URL must use PostgreSQL.");
    }
    const ssl = required("DATABASE_SSL").toLowerCase();
    if (ssl !== "true" && ssl !== "false") throw new Error("DATABASE_SSL must be true or false.");
    const ca = process.env.DATABASE_SSL_CA?.trim();
    if (ca && ssl !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
    operationalKek = parseKek(required("SERVER_CREDENTIAL_ROTATION_OPERATIONAL_KEK_BASE64"));
    const encryptionKeyId = required("SERVER_CREDENTIAL_ROTATION_ENCRYPTION_KEY_ID");
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(encryptionKeyId)) throw new Error("Credential rotation encryption key ID is invalid.");
    pool = new Pool({
      connectionString: databaseUrl,
      max: integer("SERVER_CREDENTIAL_ROTATION_PG_POOL_MAX", 5, 1, 30),
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      ssl: ssl === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
    });
    await pool.query("SELECT 1");
    if (abort.signal.aborted) return;
    await runCredentialRotationWorker({
      store: new PostgresServerCredentialRotationWorkerStore(pool),
      operationalKek,
      encryptionKeyId,
      config: {
        workerId: randomUUID(),
        pollIntervalMs: integer("SERVER_CREDENTIAL_ROTATION_POLL_INTERVAL_MS", 5_000, 250, 60_000),
        batchSize: integer("SERVER_CREDENTIAL_ROTATION_BATCH_SIZE", 5, 1, 50),
        leaseSeconds: integer("SERVER_CREDENTIAL_ROTATION_LEASE_SECONDS", 120, 15, 900),
        maxAttempts: integer("SERVER_CREDENTIAL_ROTATION_MAX_ATTEMPTS", 12, 1, 100),
      },
      signal: abort.signal,
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    operationalKek?.fill(0);
    if (pool) await pool.end();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({
      event: "credential_rotation_worker_startup_failed",
      errorCode: "startup_failed",
    }) + "\n");
    process.exitCode = 1;
  });
}
