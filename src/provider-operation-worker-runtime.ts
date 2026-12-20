import { setTimeout as sleep } from "node:timers/promises";
import { processProviderOperationBatch } from "./provider-operation-worker.js";
import type { DedicatedServerProviderAdapter, ProviderOperationBatchResult } from "./provider-operation-worker.js";
import type { PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";
import type { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";

export interface ProviderOperationWorkerRuntimeConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  operationTimeoutMs: number;
  maxAttempts: number;
  heartbeatIntervalMs?: number;
}

export type ProviderWorkerLog = (entry: Record<string, string | number | null>) => void;

function validateConfig(config: ProviderOperationWorkerRuntimeConfig): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.workerId)) {
    throw new TypeError("workerId must be a UUID.");
  }
  if (!Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 100 ||
      !Number.isSafeInteger(config.leaseSeconds) || config.leaseSeconds < 10 || config.leaseSeconds > 900 ||
      !Number.isSafeInteger(config.operationTimeoutMs) || config.operationTimeoutMs < 1_000 || config.operationTimeoutMs > 300_000 ||
      config.leaseSeconds < Math.ceil(config.operationTimeoutMs / 1_000) + 10 ||
      !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) {
    throw new TypeError("Provider worker runtime configuration is outside safe bounds.");
  }
}

function backoffMs(pollIntervalMs: number, consecutiveFailures: number): number {
  return Math.min(60_000, pollIntervalMs * (2 ** Math.min(consecutiveFailures, 5)));
}

async function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/**
 * Runs until the supplied signal is aborted. Shutdown stops new claims and
 * waits for the currently claimed batch to settle before returning.
 */
export async function runProviderOperationWorker(input: {
  store: Pick<PostgresProviderOperationStore, "claim" | "complete" | "fail" | "release" | "getSummary">;
  workerRegistry?: Pick<PostgresProviderWorkerRegistry, "start" | "heartbeat" | "stop">;
  provider: DedicatedServerProviderAdapter;
  config: ProviderOperationWorkerRuntimeConfig;
  signal: AbortSignal;
  log?: ProviderWorkerLog;
}): Promise<void> {
  validateConfig(input.config);
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\n"));
  let consecutiveFailures = 0;
  let lastSummary = "";
  let workerHealth: "healthy" | "degraded" = "healthy";
  let workerErrorCode: string | undefined;
  const heartbeatIntervalMs = input.config.heartbeatIntervalMs ?? 10_000;
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1_000 || heartbeatIntervalMs > 60_000) {
    throw new TypeError("heartbeatIntervalMs is outside safe bounds.");
  }
  await input.workerRegistry?.start(input.config.workerId);
  let heartbeatInFlight = false;
  const sendHeartbeat = () => {
    if (!input.workerRegistry || heartbeatInFlight || input.signal.aborted) return;
    heartbeatInFlight = true;
    void input.workerRegistry.heartbeat(input.config.workerId, workerHealth, workerErrorCode)
      .catch(() => log({ event: "provider_worker_heartbeat_failed", workerId: input.config.workerId, errorCode: "worker_heartbeat_unavailable" }))
      .finally(() => { heartbeatInFlight = false; });
  };
  const heartbeatTimer = input.workerRegistry ? setInterval(sendHeartbeat, heartbeatIntervalMs) : undefined;
  heartbeatTimer?.unref?.();

  log({ event: "provider_worker_started", workerId: input.config.workerId });
  try {
  while (!input.signal.aborted) {
    try {
      const batch: ProviderOperationBatchResult = await processProviderOperationBatch({
        store: input.store,
        provider: input.provider,
        workerId: input.config.workerId,
        limit: input.config.batchSize,
        leaseSeconds: input.config.leaseSeconds,
        operationTimeoutMs: input.config.operationTimeoutMs,
        maxAttempts: input.config.maxAttempts,
        signal: input.signal,
      });
      consecutiveFailures = 0;
      if (batch.claimed > 0) {
        log({ event: "provider_worker_batch", workerId: input.config.workerId, ...batch });
      }
      const summary = await input.store.getSummary();
      const summaryKey = JSON.stringify(summary);
      if (summaryKey !== lastSummary) {
        log({ event: "provider_worker_health", workerId: input.config.workerId, ...summary });
        lastSummary = summaryKey;
      }
      if (workerHealth !== "healthy") {
        workerHealth = "healthy";
        workerErrorCode = undefined;
        sendHeartbeat();
      }
      await wait(input.config.pollIntervalMs, input.signal);
    } catch {
      consecutiveFailures += 1;
      if (workerHealth !== "degraded") {
        workerHealth = "degraded";
        workerErrorCode = "worker_cycle_failed";
        sendHeartbeat();
      }
      log({
        event: "provider_worker_cycle_failed",
        workerId: input.config.workerId,
        errorCode: "worker_cycle_failed",
        consecutiveFailures,
      });
      await wait(backoffMs(input.config.pollIntervalMs, consecutiveFailures), input.signal);
    }
  }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    await input.workerRegistry?.stop(input.config.workerId);
    log({ event: "provider_worker_stopped", workerId: input.config.workerId });
  }
}
