import { setTimeout as sleep } from "node:timers/promises";
import type { ExpiredMatchLeaseRecoveryResult } from "./postgres-expired-match-lease-recovery-store.js";

export interface ExpiredMatchRecoveryWorkerConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  maxShards: number;
}

function validate(config: ExpiredMatchRecoveryWorkerConfig): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.workerId) ||
      !Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 1000 ||
      !Number.isSafeInteger(config.leaseSeconds) || config.leaseSeconds < 10 || config.leaseSeconds > 900 ||
      !Number.isSafeInteger(config.maxShards) || config.maxShards < 1 || config.maxShards > 16) {
    throw new TypeError("Expired-match recovery worker configuration is outside safe bounds.");
  }
}

async function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** Runs bounded fenced-recovery cycles until shutdown is requested. */
export async function runExpiredMatchRecoveryWorker(input: {
  config: ExpiredMatchRecoveryWorkerConfig;
  signal: AbortSignal;
  recoverBatch: (options: { limit: number; leaseSeconds: number; maxShards: number }) =>
    Promise<ExpiredMatchLeaseRecoveryResult>;
  log?: (entry: Record<string, string | number>) => void;
}): Promise<void> {
  validate(input.config);
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\n"));
  let consecutiveFailures = 0;
  log({ event: "expired_match_recovery_worker_started", workerId: input.config.workerId });
  try {
    while (!input.signal.aborted) {
      try {
        const result = await input.recoverBatch({
          limit: input.config.batchSize,
          leaseSeconds: input.config.leaseSeconds,
          maxShards: input.config.maxShards,
        });
        consecutiveFailures = 0;
        if (result.examined > 0 || result.inconsistent > 0) {
          log({
            event: "expired_match_recovery_worker_batch",
            workerId: input.config.workerId,
            ...result,
          });
        }
        await wait(input.config.pollIntervalMs, input.signal);
      } catch {
        consecutiveFailures += 1;
        log({
          event: "expired_match_recovery_worker_cycle_failed",
          workerId: input.config.workerId,
          errorCode: "recovery_cycle_failed",
          consecutiveFailures,
        });
        const backoff = Math.min(60_000, input.config.pollIntervalMs * (2 ** Math.min(consecutiveFailures, 5)));
        await wait(backoff, input.signal);
      }
    }
  } finally {
    log({ event: "expired_match_recovery_worker_stopped", workerId: input.config.workerId });
  }
}
