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
  heartbeatTokenHash: "a".repeat(64),
  admissionCredentialHash: "b".repeat(64),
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

test("registration worker sends only stable secret digests and records server identity", async () => {
  const { store, calls } = fakeStore();
  const serverId = "50000000-0000-4000-8000-000000000005";
  const result = await processServerRegistrationBatch({
    store,
    api: { async registerServer(command) {
      assert.equal(command.registrationRequestId, registration.registrationRequestId);
      assert.equal(command.heartbeatTokenHash, registration.heartbeatTokenHash);
      assert.equal(command.admissionCredentialHash, registration.admissionCredentialHash);
      assert.equal("heartbeatToken" in command, false);
      assert.equal("admissionCredential" in command, false);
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
