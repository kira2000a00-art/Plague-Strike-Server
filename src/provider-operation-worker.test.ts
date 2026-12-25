import assert from "node:assert/strict";
import test from "node:test";
import {
  processProviderOperationBatch,
  ProviderOperationError,
} from "./provider-operation-worker.js";
import type { ClaimedProviderOperation } from "./postgres-provider-operation-store.js";

const operation: ClaimedProviderOperation = {
  operationId: "20000000-0000-4000-8000-000000000002",
  serverInstanceId: "10000000-0000-4000-8000-000000000001",
  providerServerId: "provider-vm-123",
  operationType: "terminate_server",
  attempt: 2,
  leaseToken: "30000000-0000-4000-8000-000000000003",
};

function storeMock(overrides: Partial<{
  claim: () => Promise<ClaimedProviderOperation[]>;
  complete: () => Promise<boolean>;
  fail: (input: unknown) => Promise<"retry_scheduled" | "dead_letter" | "lease_lost">;
}> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    store: {
      async claim(input: unknown) {
        calls.push({ method: "claim", args: [input] });
        return overrides.claim ? overrides.claim() : [operation];
      },
      async complete(...args: unknown[]) {
        calls.push({ method: "complete", args });
        return overrides.complete ? overrides.complete() : true;
      },
      async fail(input: unknown) {
        calls.push({ method: "fail", args: [input] });
        return overrides.fail ? overrides.fail(input) : "retry_scheduled" as const;
      },
    },
  };
}

test("provider worker executes termination and acknowledges the same idempotency key", async () => {
  const mock = storeMock();
  const providerCalls: unknown[] = [];
  const result = await processProviderOperationBatch({
    store: mock.store,
    provider: {
      async terminateServer(input) { providerCalls.push(input); return { status: "terminated", confirmationId: "fake-op-123" }; },
    },
    workerId: "40000000-0000-4000-8000-000000000004",
  });
  assert.deepEqual(result, {
    claimed: 1, completed: 1, retryScheduled: 0, deadLettered: 0, leaseLost: 0,
  });
  assert.equal(providerCalls.length, 1);
  const providerCall = providerCalls[0] as Record<string, unknown>;
  assert.equal(providerCall.operationId, operation.operationId);
  assert.equal(providerCall.serverInstanceId, operation.serverInstanceId);
  assert.equal(providerCall.providerServerId, operation.providerServerId);
  const completeCall = mock.calls.find(call => call.method === "complete");
  assert.deepEqual(completeCall?.args[2], { status: "terminated", confirmationId: "fake-op-123" });
  assert.ok(providerCall.signal instanceof AbortSignal);
  assert.deepEqual(mock.calls.map(call => call.method), ["claim", "complete"]);
});

test("provider worker retries transient failures with bounded exponential delay and safe error code", async () => {
  const mock = storeMock({
    claim: async () => [{ ...operation, attempt: 4 }],
  });
  const result = await processProviderOperationBatch({
    store: mock.store,
    provider: {
      async terminateServer() { throw new ProviderOperationError("provider_timeout"); },
    },
    workerId: "40000000-0000-4000-8000-000000000004",
  });
  assert.deepEqual(result, {
    claimed: 1, completed: 0, retryScheduled: 1, deadLettered: 0, leaseLost: 0,
  });
  const failure = mock.calls.find(call => call.method === "fail")?.args[0] as Record<string, unknown>;
  assert.equal(failure.errorCode, "provider_timeout");
  assert.equal(failure.retryDelaySeconds, 40);
});

test("provider worker does not persist raw provider error messages", async () => {
  const mock = storeMock();
  const result = await processProviderOperationBatch({
    store: mock.store,
    provider: {
      async terminateServer() { throw new Error("secret-token=do-not-store"); },
    },
    workerId: "40000000-0000-4000-8000-000000000004",
  });
  assert.equal(result.retryScheduled, 1);
  const failure = mock.calls.find(call => call.method === "fail")?.args[0] as Record<string, unknown>;
  assert.equal(failure.errorCode, "provider_error");
  assert.equal(JSON.stringify(failure).includes("secret-token"), false);
});

test("provider worker leaves acknowledgement failures for lease-based recovery", async () => {
  const mock = storeMock({
    complete: async () => { throw new Error("database unavailable"); },
  });
  const result = await processProviderOperationBatch({
    store: mock.store,
    provider: { async terminateServer() { return { status: "terminated", confirmationId: "fake-op-123" }; } },
    workerId: "40000000-0000-4000-8000-000000000004",
  });
  assert.equal(result.leaseLost, 1);
  assert.deepEqual(mock.calls.map(call => call.method), ["claim", "complete"]);
});

test("provider worker records dead letters and lost leases without claiming completion", async () => {
  const dead = storeMock({ fail: async () => "dead_letter" });
  const deadResult = await processProviderOperationBatch({
    store: dead.store,
    provider: { async terminateServer() { throw new Error("failure"); } },
    workerId: "40000000-0000-4000-8000-000000000004",
    maxAttempts: 1,
  });
  assert.equal(deadResult.deadLettered, 1);

  const lost = storeMock({ complete: async () => false });
  const lostResult = await processProviderOperationBatch({
    store: lost.store,
    provider: { async terminateServer() { return { status: "terminated", confirmationId: "fake-op-lost-lease" }; } },
    workerId: "40000000-0000-4000-8000-000000000004",
  });
  assert.equal(lostResult.leaseLost, 1);
});


test("provider worker refuses completion without valid provider confirmation", async () => {
  const mock = storeMock();
  const result = await processProviderOperationBatch({
    store: mock.store,
    provider: { async terminateServer() { return { status: "accepted", confirmationId: "request-only" } as never; } },
    workerId: "40000000-0000-4000-8000-000000000004",
  });
  assert.equal(result.retryScheduled, 1);
  assert.equal(mock.calls.some(call => call.method === "complete"), false);
  const failure = mock.calls.find(call => call.method === "fail")?.args[0] as Record<string, unknown>;
  assert.equal(failure.errorCode, "provider_confirmation_invalid");
});

test("provider worker enforces its deadline when the adapter ignores AbortSignal", async () => {
  const mock = storeMock();
  const result = await processProviderOperationBatch({
    store: mock.store,
    provider: {
      async terminateServer() {
        // Deliberately never settle and ignore the supplied AbortSignal.
        return new Promise<never>(() => {});
      },
    },
    workerId: "40000000-0000-4000-8000-000000000004",
    operationTimeoutMs: 1_000,
    leaseSeconds: 120,
  });
  assert.equal(result.retryScheduled, 1);
  assert.equal(mock.calls.some(call => call.method === "complete"), false);
  const failure = mock.calls.find(call => call.method === "fail")?.args[0] as Record<string, unknown>;
  assert.equal(failure.errorCode, "provider_timeout");
});

