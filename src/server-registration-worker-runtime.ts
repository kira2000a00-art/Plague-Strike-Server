import { setTimeout as sleep } from "node:timers/promises";
import { processServerRegistrationBatch } from "./server-registration-worker.js";
import type { ServerRegistrationApi } from "./server-registration-worker.js";
import type { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import type { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";

export interface ServerRegistrationWorkerConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  operationTimeoutMs: number;
  maxAttempts: number;
  heartbeatIntervalMs?: number;
}

function validate(config: ServerRegistrationWorkerConfig): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.workerId) ||
      !Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 100 ||
      !Number.isSafeInteger(config.leaseSeconds) || config.leaseSeconds < 10 || config.leaseSeconds > 900 ||
      !Number.isSafeInteger(config.operationTimeoutMs) || config.operationTimeoutMs < 1_000 ||
      config.operationTimeoutMs > 300_000 || config.leaseSeconds < Math.ceil(config.operationTimeoutMs / 1000) + 10 ||
      !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) {
    throw new TypeError("Server registration worker configuration is outside safe bounds.");
  }
}

async function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try { await sleep(ms, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}

export async function runServerRegistrationWorker(input: {
  store: Pick<PostgresServerRegistrationStore, "claim" | "complete" | "fail" | "release" | "getSummary">;
  api: ServerRegistrationApi;
  workerRegistry?: Pick<PostgresProviderWorkerRegistry, "start" | "heartbeat" | "stop">;
  config: ServerRegistrationWorkerConfig;
  signal: AbortSignal;
  log?: (entry: Record<string, string | number | null>) => void;
}): Promise<void> {
  validate(input.config);
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\n"));
  const heartbeatIntervalMs = input.config.heartbeatIntervalMs ?? 10_000;
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1_000 || heartbeatIntervalMs > 60_000) {
    throw new TypeError("Worker heartbeat interval is outside safe bounds.");
  }
  await input.workerRegistry?.start(input.config.workerId);
  let heartbeatInFlight = false;
  const heartbeat = () => {
    if (!input.workerRegistry || heartbeatInFlight || input.signal.aborted) return;
    heartbeatInFlight = true;
    void input.workerRegistry.heartbeat(input.config.workerId)
      .catch(() => log({ event: "server_registration_worker_heartbeat_failed", errorCode: "worker_heartbeat_unavailable" }))
      .finally(() => { heartbeatInFlight = false; });
  };
  const timer = input.workerRegistry ? setInterval(heartbeat, heartbeatIntervalMs) : undefined;
  timer?.unref?.();
  log({ event: "server_registration_worker_started", workerId: input.config.workerId });
  let failures = 0;
  let lastSummary = "";
  try {
    while (!input.signal.aborted) {
      try {
        const batch = await processServerRegistrationBatch({
          store: input.store, api: input.api, workerId: input.config.workerId,
          limit: input.config.batchSize, leaseSeconds: input.config.leaseSeconds,
          operationTimeoutMs: input.config.operationTimeoutMs, maxAttempts: input.config.maxAttempts,
          signal: input.signal,
        });
        failures = 0;
        if (batch.claimed > 0) log({ event: "server_registration_worker_batch", workerId: input.config.workerId, ...batch });
        const summary = await input.store.getSummary();
        const summaryKey = JSON.stringify(summary);
        if (summaryKey !== lastSummary) {
          log({ event: "server_registration_worker_health", workerId: input.config.workerId, ...summary });
          lastSummary = summaryKey;
        }
        await wait(input.config.pollIntervalMs, input.signal);
      } catch {
        failures += 1;
        log({ event: "server_registration_worker_cycle_failed", workerId: input.config.workerId, errorCode: "worker_cycle_failed", consecutiveFailures: failures });
        await wait(Math.min(60_000, input.config.pollIntervalMs * (2 ** Math.min(failures, 5))), input.signal);
      }
    }
  } finally {
    if (timer) clearInterval(timer);
    await input.workerRegistry?.stop(input.config.workerId);
    log({ event: "server_registration_worker_stopped", workerId: input.config.workerId });
  }
}
