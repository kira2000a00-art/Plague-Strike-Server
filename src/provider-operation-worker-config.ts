import { isAbsolute } from "node:path";
import { readConfigValue, requiredConfigValue } from "./worker-config-value.js";
import type { ProviderOperationWorkerRuntimeConfig } from "./provider-operation-worker-runtime.js";

export interface ProviderOperationWorkerEnvironment {
  databaseUrl: string;
  databaseSsl: boolean;
  databaseSslCa?: string;
  poolMax: number;
  adapterModulePath: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  operationTimeoutMs: number;
  maxAttempts: number;
  heartbeatIntervalMs: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  return requiredConfigValue(env, name);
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

export function parseProviderOperationWorkerEnvironment(
  env: NodeJS.ProcessEnv,
): ProviderOperationWorkerEnvironment {
  const databaseUrl = required(env, "DATABASE_URL");
  let database: URL;
  try { database = new URL(databaseUrl); } catch { throw new Error("DATABASE_URL must be a valid PostgreSQL URL."); }
  if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres:// or postgresql://.");
  }

  const sslRaw = required(env, "DATABASE_SSL").toLowerCase();
  if (sslRaw !== "true" && sslRaw !== "false") {
    throw new Error("DATABASE_SSL must be explicitly true or false.");
  }
  const databaseSsl = sslRaw === "true";
  const databaseSslCa = readConfigValue(env, "DATABASE_SSL_CA")?.trim() || undefined;
  if (databaseSslCa && !databaseSsl) throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");

  const adapterModulePath = required(env, "PROVIDER_WORKER_ADAPTER_MODULE");
  if (!isAbsolute(adapterModulePath)) {
    throw new Error("PROVIDER_WORKER_ADAPTER_MODULE must be an absolute filesystem path to trusted code.");
  }

  const pollIntervalMs = integer(env, "PROVIDER_WORKER_POLL_INTERVAL_MS", 5_000, 250, 60_000);
  const batchSize = integer(env, "PROVIDER_WORKER_BATCH_SIZE", 5, 1, 100);
  const leaseSeconds = integer(env, "PROVIDER_WORKER_LEASE_SECONDS", 120, 10, 900);
  const operationTimeoutMs = integer(env, "PROVIDER_WORKER_OPERATION_TIMEOUT_MS", 60_000, 1_000, 300_000);
  const maxAttempts = integer(env, "PROVIDER_WORKER_MAX_ATTEMPTS", 12, 1, 100);
  const heartbeatIntervalMs = integer(env, "PROVIDER_WORKER_HEARTBEAT_INTERVAL_MS", 10_000, 1_000, 20_000);
  if (leaseSeconds < Math.ceil(operationTimeoutMs / 1_000) + 10) {
    throw new Error("PROVIDER_WORKER_LEASE_SECONDS must exceed the operation timeout by at least 10 seconds.");
  }

  return {
    databaseUrl,
    databaseSsl,
    ...(databaseSslCa ? { databaseSslCa } : {}),
    poolMax: integer(env, "PG_POOL_MAX", 3, 1, 20),
    adapterModulePath,
    pollIntervalMs,
    batchSize,
    leaseSeconds,
    operationTimeoutMs,
    maxAttempts,
    heartbeatIntervalMs,
  };
}

export function toWorkerRuntimeConfig(
  workerId: string,
  environment: ProviderOperationWorkerEnvironment,
): ProviderOperationWorkerRuntimeConfig {
  return {
    workerId,
    pollIntervalMs: environment.pollIntervalMs,
    batchSize: environment.batchSize,
    leaseSeconds: environment.leaseSeconds,
    operationTimeoutMs: environment.operationTimeoutMs,
    maxAttempts: environment.maxAttempts,
    heartbeatIntervalMs: environment.heartbeatIntervalMs,
  };
}
