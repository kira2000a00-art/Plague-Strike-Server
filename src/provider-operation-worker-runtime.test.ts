import assert from "node:assert/strict";
import test from "node:test";
import { runProviderOperationWorker } from "./provider-operation-worker-runtime.js";
import type { ClaimedProviderOperation } from "./postgres-provider-operation-store.js";

const operation: ClaimedProviderOperation = {
  operationId: "20000000-0000-4000-8000-000000000002",
  serverInstanceId: "10000000-0000-4000-8000-000000000001",
  providerServerId: "provider-vm-123",
  operationType: "terminate_server",
  attempt: 1,
  leaseToken: "30000000-0000-4000-8000-000000000003",
};

const config = {
  workerId: "40000000-0000-4000-8000-000000000004",
  pollIntervalMs: 250,
  batchSize: 1,
  leaseSeconds: 30,
  operationTimeoutMs: 1_000,
  maxAttempts: 12,
};

function summary() {
  return {
    pending: 0, processing: 0, completed: 1, deadLetter: 0,
    expiredLeases: 0, oldestPendingAgeSeconds: null,
  };
}

test("worker stops claiming on shutdown and waits for the active provider operation", async () => {
  const controller = new AbortController();
  let resolveProvider!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const providerFinished = new Promise<void>(resolve => { resolveProvider = resolve; });
  let claimCount = 0;
  let completed = false;
  let workerFinished = false;
  const logs: Array<Record<string, unknown>> = [];

  const running = runProviderOperationWorker({
    config,
    signal: controller.signal,
    log: entry => logs.push(entry),
    store: {
      async claim() {
        claimCount += 1;
        return claimCount === 1 ? [operation] : [];
      },
      async complete() { completed = true; return true; },
      async fail() { return "retry_scheduled" as const; },
      async getSummary() { return summary(); },
    },
    provider: {
      async terminateServer(input) {
        assert.ok(input.signal instanceof AbortSignal);
        markStarted();
        await providerFinished;
        return { status: "terminated", confirmationId: "fake-op-123" };
      },
    },
  }).then(() => { workerFinished = true; });

  await started;
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(workerFinished, false);
  resolveProvider();
  await running;

  assert.equal(completed, true);
  assert.equal(claimCount, 1);
  assert.equal(workerFinished, true);
  assert.ok(logs.some(entry => entry.event === "provider_worker_stopped"));
});

test("worker backs off after database errors and exits cleanly when shutdown is requested", async () => {
  const controller = new AbortController();
  const logs: Array<Record<string, unknown>> = [];
  let claims = 0;
  await runProviderOperationWorker({
    config,
    signal: controller.signal,
    log: entry => {
      logs.push(entry);
      if (entry.event === "provider_worker_cycle_failed") controller.abort();
    },
    store: {
      async claim() { claims += 1; throw new Error("database password must not be logged"); },
      async complete() { return true; },
      async fail() { return "retry_scheduled" as const; },
      async getSummary() { return summary(); },
    },
    provider: { async terminateServer() { throw new Error("must not run"); } },
  });

  assert.equal(claims, 1);
  const failure = logs.find(entry => entry.event === "provider_worker_cycle_failed");
  assert.equal(failure?.errorCode, "worker_cycle_failed");
  assert.equal(JSON.stringify(logs).includes("database password"), false);
  assert.ok(logs.some(entry => entry.event === "provider_worker_stopped"));
});

test("worker reports degraded health on cycle failure and recovers after a successful cycle", async () => {
  const controller = new AbortController();
  const healthStates: Array<{ health: string; errorCode?: string }> = [];
  let claims = 0;
  await runProviderOperationWorker({
    config,
    signal: controller.signal,
    workerRegistry: {
      async start() {},
      async heartbeat(_workerId, health, errorCode) {
        healthStates.push({ health: health ?? "healthy", ...(errorCode ? { errorCode } : {}) });
        if (health === "healthy" && healthStates.some(state => state.health === "degraded")) {
          controller.abort();
        }
      },
      async stop() {},
    },
    store: {
      async claim() {
        claims += 1;
        if (claims === 1) throw new Error("database unavailable");
        return [];
      },
      async complete() { return true; },
      async fail() { return "retry_scheduled" as const; },
      async getSummary() { return summary(); },
    },
    provider: { async terminateServer() { return { status: "terminated", confirmationId: "fake-op-123" }; } },
  });

  assert.deepEqual(healthStates, [
    { health: "degraded", errorCode: "worker_cycle_failed" },
    { health: "healthy" },
  ]);
  assert.equal(claims, 2);
});

test("worker rejects lease settings that cannot cover operation timeout", async () => {
  const controller = new AbortController();
  await assert.rejects(runProviderOperationWorker({
    config: { ...config, leaseSeconds: 10 },
    signal: controller.signal,
    store: {
      async claim() { return []; },
      async complete() { return true; },
      async fail() { return "retry_scheduled" as const; },
      async getSummary() { return summary(); },
    },
    provider: { async terminateServer() { return { status: "terminated", confirmationId: "unused-test-confirmation" }; } },
  }), /outside safe bounds/);
});
