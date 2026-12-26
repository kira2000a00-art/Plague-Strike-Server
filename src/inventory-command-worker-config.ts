import type { InventoryPrincipalPolicy } from "./player-inventory-command-gateway.js";

export interface InventoryCommandWorkerEnvironment {
  databaseUrl: string;
  databaseSsl: boolean;
  databaseSslCa?: string;
  poolMax: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  transactionTimeoutMs: number;
  host: "127.0.0.1" | "::1";
  port: number;
  serviceKeyId: string;
  serviceSecret: string;
  principalId: string;
  grantOrigins: Array<"reward" | "case" | "compensation">;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim() || String(fallback);
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  return value;
}

function parseGrantOrigins(raw: string): Array<"reward" | "case" | "compensation"> {
  const values = raw.split(",").map(value => value.trim());
  const allowed = new Set(["reward", "case", "compensation"]);
  if (values.length === 0 || values.some(value => value.length === 0 || !allowed.has(value)) ||
      new Set(values).size !== values.length) {
    throw new Error("INVENTORY_GRANT_ORIGINS must contain unique values from reward,case,compensation.");
  }
  return values as Array<"reward" | "case" | "compensation">;
}

export function parseInventoryCommandWorkerEnvironment(
  env: NodeJS.ProcessEnv,
  credentials: { databaseUrl: string; serviceSecret: string },
): InventoryCommandWorkerEnvironment {
  const databaseUrl = credentials.databaseUrl.trim();
  let database: URL;
  try { database = new URL(databaseUrl); } catch { throw new Error("DATABASE_URL must be a valid PostgreSQL URL."); }
  if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres:// or postgresql://.");
  }
  if (Buffer.byteLength(credentials.serviceSecret.trim(), "utf8") < 32) {
    throw new Error("INVENTORY_SERVICE_SECRET must contain at least 32 bytes.");
  }

  const sslRaw = required(env, "DATABASE_SSL").toLowerCase();
  if (sslRaw !== "true" && sslRaw !== "false") throw new Error("DATABASE_SSL must be explicitly true or false.");
  const databaseSsl = sslRaw === "true";
  const databaseSslCa = env.DATABASE_SSL_CA?.trim() || undefined;
  if (databaseSslCa && !databaseSsl) throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");

  const host = env.INVENTORY_WORKER_HOST?.trim() || "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new Error("INVENTORY_WORKER_HOST must be loopback-only (127.0.0.1 or ::1).");
  }
  const serviceKeyId = required(env, "INVENTORY_SERVICE_KEY_ID");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(serviceKeyId)) throw new Error("Invalid INVENTORY_SERVICE_KEY_ID.");
  const principalId = required(env, "INVENTORY_SERVICE_PRINCIPAL_ID");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(principalId)) throw new Error("Invalid INVENTORY_SERVICE_PRINCIPAL_ID.");

  const statementTimeoutMs = integer(env, "PG_STATEMENT_TIMEOUT_MS", 8_000, 1_000, 30_000);
  const lockTimeoutMs = integer(env, "PG_LOCK_TIMEOUT_MS", 2_000, 100, 10_000);
  const idleInTransactionTimeoutMs = integer(
    env, "PG_IDLE_IN_TRANSACTION_TIMEOUT_MS", 10_000, 1_000, 60_000,
  );
  const transactionTimeoutMs = integer(env, "PG_TRANSACTION_TIMEOUT_MS", 20_000, 5_000, 60_000);
  if (lockTimeoutMs >= statementTimeoutMs) {
    throw new Error("PG_LOCK_TIMEOUT_MS must be lower than PG_STATEMENT_TIMEOUT_MS.");
  }
  if (transactionTimeoutMs <= Math.max(statementTimeoutMs, idleInTransactionTimeoutMs)) {
    throw new Error("PG_TRANSACTION_TIMEOUT_MS must be greater than statement and idle-in-transaction timeouts.");
  }

  return {
    databaseUrl,
    databaseSsl,
    ...(databaseSslCa ? { databaseSslCa } : {}),
    poolMax: integer(env, "PG_POOL_MAX", 3, 1, 10),
    statementTimeoutMs,
    lockTimeoutMs,
    idleInTransactionTimeoutMs,
    transactionTimeoutMs,
    host,
    port: integer(env, "INVENTORY_WORKER_PORT", 8091, 1024, 65535),
    serviceKeyId,
    serviceSecret: credentials.serviceSecret.trim(),
    principalId,
    grantOrigins: parseGrantOrigins(required(env, "INVENTORY_GRANT_ORIGINS")),
  };
}

export function inventoryWorkerPrincipalPolicy(
  environment: InventoryCommandWorkerEnvironment,
): Record<string, InventoryPrincipalPolicy> {
  return {
    [environment.principalId]: {
      actorKind: "system",
      grantOrigins: [...environment.grantOrigins],
      canRevoke: false,
    },
  };
}
