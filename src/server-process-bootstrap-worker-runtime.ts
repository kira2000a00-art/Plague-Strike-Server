import { setTimeout as sleep } from "node:timers/promises";
import { processServerProcessBootstrapBatch } from "./server-process-bootstrap-worker.js";
import type { DedicatedServerProcessBootstrapProvider } from "./dedicated-server-process-bootstrap-provider.js";
import type { PostgresServerProcessBootstrapStore } from "./postgres-server-process-bootstrap-store.js";
import type { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";

export interface ServerProcessBootstrapWorkerConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  operationTimeoutMs: number;
  maxAttempts: number;
}

export async function runServerProcessBootstrapWorker(input: {
  bootstrap: PostgresServerProcessBootstrapStore;
  registrations: PostgresServerRegistrationStore;
  provider: DedicatedServerProcessBootstrapProvider;
  config: ServerProcessBootstrapWorkerConfig;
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
    throw new TypeError("Server process bootstrap worker configuration is outside safe bounds.");
  }
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\n"));
  log({ event: "server_process_bootstrap_worker_started", workerId: config.workerId });
  let failures = 0;
  try {
    while (!input.signal.aborted) {
      try {
        const result = await processServerProcessBootstrapBatch({
          bootstrap: input.bootstrap,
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
        if (result.enqueued > 0 || result.claimed > 0) {
          log({ event: "server_process_bootstrap_worker_batch", workerId: config.workerId, ...result });
        }
        if (!input.signal.aborted) {
          try { await sleep(config.pollIntervalMs, undefined, { signal: input.signal }); }
          catch (error) { if (!input.signal.aborted) throw error; }
        }
      } catch {
        failures += 1;
        log({
          event: "server_process_bootstrap_worker_cycle_failed",
          workerId: config.workerId,
          errorCode: "bootstrap_worker_cycle_failed",
          consecutiveFailures: failures,
        });
        if (!input.signal.aborted) {
          try { await sleep(Math.min(60_000, config.pollIntervalMs * (2 ** Math.min(failures, 5))), undefined, { signal: input.signal }); }
          catch (error) { if (!input.signal.aborted) throw error; }
        }
      }
    }
  } finally {
    log({ event: "server_process_bootstrap_worker_stopped", workerId: config.workerId });
  }
}
