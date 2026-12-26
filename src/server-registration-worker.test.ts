import assert from "node:assert/strict";
import test from "node:test";
import { processServerRegistrationBatch, ServerRegistrationError } from "./server-registration-worker.js";

const registration = {
  registrationRequestId: "30000000-0000-4000-8000-000000000003",
  providerServerId: "provider-worker-test",
  region: "europe" as const,
  buildId: "psz-test",
  gamePort: 27015,
  maxPlayers: 16,
  heartbeatToken: "pszsrv_" + "H".repeat(43),
  admissionCredential: "pszproc_" + "A".repeat(43),
  attempt: 1,
  leaseToken: "40000000-0000-4000-8000-000000000004",
};

function fakeStore() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    store: {
      async claim() { calls.push({ method: "claim", args: [] }); return [registration]; },
      async complete(...args: [string, string, string]) { calls.push({ method: "complete", args }); return true; },
      async fail(args: unknown) { calls.push({ method: "fail", args: [args] }); return "dead_letter" as const; },
    },
  };
}

test("registration worker sends the exact stable request and records the returned server identity", async () => {
  const { store, calls } = fakeStore();
  const serverId = "50000000-0000-4000-8000-000000000005";
  const result = await processServerRegistrationBatch({
    store,
    api: { async registerServer(command) {
      assert.equal(command.registrationRequestId, registration.registrationRequestId);
      assert.equal(command.heartbeatToken, registration.heartbeatToken);
      assert.equal(command.admissionCredential, registration.admissionCredential);
      return serverId;
    } },
    workerId: "60000000-0000-4000-8000-000000000006",
  });
  assert.deepEqual(result, { claimed: 1, completed: 1, retryScheduled: 0, deadLettered: 0, leaseLost: 0 });
  assert.deepEqual(calls.at(-1), {
    method: "complete",
    args: [registration.registrationRequestId, registration.leaseToken, serverId],
  });
});

test("permanent registration conflicts are dead-lettered instead of retried", async () => {
  const { store, calls } = fakeStore();
  const result = await processServerRegistrationBatch({
    store,
    api: { async registerServer() { throw new ServerRegistrationError("registration_conflict", false); } },
    workerId: "60000000-0000-4000-8000-000000000006",
  });
  assert.equal(result.deadLettered, 1);
  const failure = calls.find(call => call.method === "fail")?.args[0] as { retryable: boolean; errorCode: string };
  assert.equal(failure.retryable, false);
  assert.equal(failure.errorCode, "registration_conflict");
});


test("worker shutdown aborts in-flight registration and releases the lease for retry", async () => {
  const { store: baseStore, calls } = fakeStore();
  const store = {
    ...baseStore,
    async fail(args: unknown) {
      calls.push({ method: "fail", args: [args] });
      return "retry_scheduled" as const;
    },
  };
  const controller = new AbortController();
  const resultPromise = processServerRegistrationBatch({
    store,
    workerId: "60000000-0000-4000-8000-000000000006",
    signal: controller.signal,
    api: {
      registerServer(_command, signal) {
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          queueMicrotask(() => controller.abort(new Error("worker is shutting down")));
        });
      },
    },
  });

  const result = await resultPromise;
  assert.equal(result.claimed, 1);
  assert.equal(result.retryScheduled, 1);
  const failure = calls.find(call => call.method === "fail")?.args[0] as {
    retryable: boolean;
    errorCode: string;
  };
  assert.equal(failure.retryable, true);
  assert.equal(failure.errorCode, "registration_worker_shutdown");
});

test("shutdown remains retryable even if the API reports a permanent error during cancellation", async () => {
  const { store: baseStore, calls } = fakeStore();
  const store = {
    ...baseStore,
    async fail(args: unknown) {
      calls.push({ method: "fail", args: [args] });
      return "retry_scheduled" as const;
    },
  };
  const controller = new AbortController();
  const result = await processServerRegistrationBatch({
    store,
    workerId: "60000000-0000-4000-8000-000000000006",
    signal: controller.signal,
    api: {
      async registerServer() {
        controller.abort(new Error("worker is shutting down"));
        throw new ServerRegistrationError("registration_conflict", false);
      },
    },
  });

  assert.equal(result.retryScheduled, 1);
  assert.equal(result.deadLettered, 0);
  const failure = calls.find(call => call.method === "fail")?.args[0] as {
    retryable: boolean;
    errorCode: string;
  };
  assert.equal(failure.retryable, true);
  assert.equal(failure.errorCode, "registration_worker_shutdown");
});
