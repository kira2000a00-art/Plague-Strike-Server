import { setTimeout as sleep } from "node:timers/promises";
import { processProviderProvisioningBatch } from "./provider-provisioning-worker.js";
import type { DedicatedServerProvisioningProvider } from "./dedicated-server-provisioning-provider.js";
import type { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";
import type { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";

export interface ProviderProvisioningWorkerConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  operationTimeoutMs: number;
  maxAttempts: number;
}

export async function runProviderProvisioningWorker(input: {
  provisioning: PostgresProviderProvisioningStore;
  registrations: PostgresServerRegistrationStore;
  provider: DedicatedServerProvisioningProvider;
  config: ProviderProvisioningWorkerConfig;
  signal: AbortSignal;
  log?: (entry: Record<string, string | number>) => void;
}): Promise<void> {
  const config = input.config;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.workerId) ||
      !Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 50 ||
      !Number.isSafeInteger(config.leaseSeconds) || config.leaseSeconds < 15 || config.leaseSeconds > 900 ||
      !Number.isSafeInteger(config.operationTimeoutMs) || config.operationTimeoutMs < 1_000 ||
      config.operationTimeoutMs > 300_000 || config.leaseSeconds < Math.ceil(config.operationTimeoutMs / 1000) + 10 ||
      !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) {
    throw new TypeError("Provider provisioning worker configuration is outside safe bounds.");
  }
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\n"));
  log({ event: "provider_provisioning_worker_started", workerId: config.workerId });
  let failures = 0;
  try {
    while (!input.signal.aborted) {
      try {
        const result = await processProviderProvisioningBatch({
          provisioning: input.provisioning,
          registrations: input.registrations,
          provider: input.provider,
          workerId: config.workerId,
          limit: config.batchSize,
          leaseSeconds: config.leaseSeconds,
          operationTimeoutMs: config.operationTimeoutMs,
          maxAttempts: config.maxAttempts,
          signal: input.signal,
        });
        failures = 0;
        if (result.claimed > 0) log({ event: "provider_provisioning_worker_batch", workerId: config.workerId, ...result });
        if (!input.signal.aborted) {
          try { await sleep(config.pollIntervalMs, undefined, { signal: input.signal }); }
          catch (error) { if (!input.signal.aborted) throw error; }
        }
      } catch {
        failures += 1;
        log({ event: "provider_provisioning_worker_cycle_failed", workerId: config.workerId, errorCode: "worker_cycle_failed", consecutiveFailures: failures });
        if (!input.signal.aborted) {
          try { await sleep(Math.min(60_000, config.pollIntervalMs * (2 ** Math.min(failures, 5))), undefined, { signal: input.signal }); }
          catch (error) { if (!input.signal.aborted) throw error; }
        }
      }
    }
  } finally {
    log({ event: "provider_provisioning_worker_stopped", workerId: config.workerId });
  }
}
