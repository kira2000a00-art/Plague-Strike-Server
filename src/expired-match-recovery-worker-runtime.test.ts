import assert from "node:assert/strict";
import test from "node:test";
import { runExpiredMatchRecoveryWorker } from "./expired-match-recovery-worker-runtime.js";

const config = {
  workerId: "123e4567-e89b-42d3-a456-426614174000",
  pollIntervalMs: 250,
  batchSize: 6,
  leaseSeconds: 900,
  maxShards: 16,
};

test("recovery worker validates bounded configuration before starting", async () => {
  const controller = new AbortController();
  await assert.rejects(() => runExpiredMatchRecoveryWorker({
    config: { ...config, maxShards: 17 },
    signal: controller.signal,
    recoverBatch: async () => ({ examined: 0, recovered: 0, skipped: 0, inconsistent: 0, shardsClaimed: 0 }),
  }), /outside safe bounds/);
});

test("recovery worker runs a bounded batch and stops after graceful abort", async () => {
  const controller = new AbortController();
  const calls: unknown[] = [];
  const successes: Record<string, string | number>[] = [];
  const events: string[] = [];
  await runExpiredMatchRecoveryWorker({
    config,
    signal: controller.signal,
    recoverBatch: async options => {
      calls.push(options);
      controller.abort();
      return { examined: 2, recovered: 1, skipped: 1, inconsistent: 0, shardsClaimed: 2 };
    },
    log: entry => {
      events.push(String(entry.event));
      if (entry.event === "expired_match_recovery_worker_cycle_succeeded") successes.push(entry);
    },
  });
  assert.deepEqual(calls, [{ limit: 6, leaseSeconds: 900, maxShards: 16 }]);
  assert.equal(successes[0]?.shardsClaimed, 2);
  assert.deepEqual(events, [
    "expired_match_recovery_worker_started",
    "expired_match_recovery_worker_cycle_succeeded",
    "expired_match_recovery_worker_stopped",
  ]);
});

test("recovery worker keeps retrying during a persistent database outage without a hot loop", async () => {
  const controller = new AbortController();
  const failures: number[] = [];
  let calls = 0;
  await runExpiredMatchRecoveryWorker({
    config: { ...config, pollIntervalMs: 250 },
    signal: controller.signal,
    recoverBatch: async () => {
      calls += 1;
      if (calls === 2) controller.abort();
      throw new Error("simulated persistent PostgreSQL outage");
    },
    log: entry => {
      if (entry.event === "expired_match_recovery_worker_cycle_failed") {
        failures.push(Number(entry.consecutiveFailures));
      }
    },
  });
  assert.equal(calls, 2, "the worker must retry after the first failed cycle");
  assert.deepEqual(failures, [1, 2],
    "consecutive database failures must increase the backoff counter rather than hot-loop");
});

test("recovery worker retries a failed cycle with bounded backoff then shuts down", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  let calls = 0;
  await runExpiredMatchRecoveryWorker({
    config: { ...config, pollIntervalMs: 250 },
    signal: controller.signal,
    recoverBatch: async () => {
      calls += 1;
      controller.abort();
      throw new Error("simulated database outage");
    },
    log: entry => events.push(String(entry.event)),
  });
  assert.equal(calls, 1);
  assert.deepEqual(events, [
    "expired_match_recovery_worker_started",
    "expired_match_recovery_worker_cycle_failed",
    "expired_match_recovery_worker_stopped",
  ]);
});


test("recovery worker logs successful empty cycles so idle and stalled workers can be distinguished", async () => {
  const controller = new AbortController();
  const successes: Record<string, string | number>[] = [];
  await runExpiredMatchRecoveryWorker({
    config,
    signal: controller.signal,
    recoverBatch: async () => {
      controller.abort();
      return { examined: 0, recovered: 0, skipped: 0, inconsistent: 0, shardsClaimed: 0 };
    },
    log: entry => {
      if (entry.event === "expired_match_recovery_worker_cycle_succeeded") successes.push(entry);
    },
  });
  assert.equal(successes.length, 1);
  assert.deepEqual(successes[0], {
    event: "expired_match_recovery_worker_cycle_succeeded",
    workerId: config.workerId,
    examined: 0,
    recovered: 0,
    skipped: 0,
    inconsistent: 0,
    shardsClaimed: 0,
  });
});
