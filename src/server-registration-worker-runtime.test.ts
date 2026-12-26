import assert from "node:assert/strict";
import test from "node:test";
import { runServerRegistrationWorker } from "./server-registration-worker-runtime.js";

test("runtime propagates shutdown to active registration and stops worker registry", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const registration = {
    registrationRequestId: "30000000-0000-4000-8000-000000000003",
    providerServerId: "provider-runtime-test",
    region: "europe" as const,
    buildId: "psz-test",
    gamePort: 27015,
    maxPlayers: 16,
    heartbeatToken: "pszsrv_" + "H".repeat(43),
    admissionCredential: "pszproc_" + "A".repeat(43),
    attempt: 1,
    leaseToken: "40000000-0000-4000-8000-000000000004",
  };
  await runServerRegistrationWorker({
    store: {
      async claim() { calls.push("claim"); return [registration]; },
      async complete() { calls.push("complete"); return true; },
      async fail(input) {
        calls.push("fail:" + input.errorCode);
        return "retry_scheduled";
      },
      async getSummary() {
        calls.push("summary");
        return {
          pending: 1, processing: 0, completed: 0, deadLetter: 0,
          expiredLeases: 0, oldestPendingAgeSeconds: 0,
        };
      },
    },
    api: {
      registerServer(_command, signal) {
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          queueMicrotask(() => controller.abort(new Error("SIGTERM")));
        });
      },
    },
    workerRegistry: {
      async start() { calls.push("start"); },
      async heartbeat() { calls.push("heartbeat"); },
      async stop() { calls.push("stop"); },
    },
    config: {
      workerId: "60000000-0000-4000-8000-000000000006",
      pollIntervalMs: 250,
      batchSize: 1,
      leaseSeconds: 90,
      operationTimeoutMs: 30_000,
      maxAttempts: 12,
    },
    signal: controller.signal,
    log: entry => calls.push(String(entry.event)),
  });

  assert.ok(calls.includes("fail:registration_worker_shutdown"));
  assert.ok(calls.includes("stop"));
  assert.equal(calls.filter(call => call === "claim").length, 1);
  assert.equal(calls.at(-1), "server_registration_worker_stopped");
});
