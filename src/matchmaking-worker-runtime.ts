import { setTimeout as sleep } from "node:timers/promises";
import { processMatchmakingBatch } from "./matchmaking-worker.js";
import type { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import type { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import type { PostgresCapacityPlanner } from "./postgres-capacity-planner.js";

export interface MatchmakingWorkerConfig {
  workerId: string;
  pollIntervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  maxAttempts: number;
}
function validate(config: MatchmakingWorkerConfig): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.workerId) ||
      !Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 100 ||
      !Number.isSafeInteger(config.leaseSeconds) || config.leaseSeconds < 10 || config.leaseSeconds > 900 ||
      !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) {
    throw new TypeError("Matchmaking worker configuration is outside safe bounds.");
  }
}
async function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try { await sleep(ms, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}
export async function runMatchmakingWorker(input: {
  store: PostgresMatchmakingMatchStore;
  allocator: PostgresMatchAllocationStore;
  capacityPlanner?: PostgresCapacityPlanner;
  config: MatchmakingWorkerConfig;
  signal: AbortSignal;
  log?: (entry: Record<string, string | number>) => void;
}): Promise<void> {
  validate(input.config);
  const log = input.log ?? (entry => process.stdout.write(JSON.stringify(entry) + "\n"));
  const releaseWorkerLock = await input.store.acquireWorkerLock(input.config.workerId);
  let failures = 0;
  try {
    log({ event: "matchmaking_worker_started", workerId: input.config.workerId });
    while (!input.signal.aborted) {
      try {
        const batch = await processMatchmakingBatch({
          store: input.store, allocator: input.allocator, workerId: input.config.workerId,
          batchSize: input.config.batchSize, leaseSeconds: input.config.leaseSeconds,
          maxAttempts: input.config.maxAttempts,
          ...(input.capacityPlanner ? { capacityPlanner: input.capacityPlanner } : {}),
        });
        failures = 0;
        const { capacityPlan, ...batchMetrics } = batch;
        if (batch.formed + batch.claimed > 0) {
          log({ event: "matchmaking_worker_batch", workerId: input.config.workerId, ...batchMetrics });
        }
        if (capacityPlan) {
          log({ event: "matchmaking_capacity_plan", workerId: input.config.workerId, ...capacityPlan });
        }
        await wait(input.config.pollIntervalMs, input.signal);
      } catch {
        failures += 1;
        log({ event: "matchmaking_worker_cycle_failed", workerId: input.config.workerId,
          errorCode: "worker_cycle_failed", consecutiveFailures: failures });
        await wait(Math.min(60_000, input.config.pollIntervalMs * (2 ** Math.min(failures, 5))), input.signal);
      }
    }
  } finally {
    try {
      await releaseWorkerLock();
    } finally {
      log({ event: "matchmaking_worker_stopped", workerId: input.config.workerId });
    }
  }
}
