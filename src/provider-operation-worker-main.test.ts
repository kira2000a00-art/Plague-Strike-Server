import assert from "node:assert/strict";
import test from "node:test";
import { installProviderWorkerShutdownHandlers } from "./provider-operation-worker-main.js";

test("worker installs idempotent SIGINT and SIGTERM shutdown handlers and removes them on cleanup", () => {
  const controller = new AbortController();
  const logs: Array<Record<string, string>> = [];
  const beforeInt = process.listenerCount("SIGINT");
  const beforeTerm = process.listenerCount("SIGTERM");
  const cleanup = installProviderWorkerShutdownHandlers(controller, entry => logs.push(entry));

  assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
  assert.equal(process.emit("SIGTERM"), true);
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(logs, [{ event: "provider_worker_shutdown_requested", signal: "SIGTERM" }]);

  cleanup();
  assert.equal(process.listenerCount("SIGINT"), beforeInt);
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
});

test("worker shutdown handler does not emit duplicate requests after the first signal", () => {
  const controller = new AbortController();
  const logs: Array<Record<string, string>> = [];
  const cleanup = installProviderWorkerShutdownHandlers(controller, entry => logs.push(entry));
  try {
    process.emit("SIGINT");
    process.emit("SIGTERM");
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.signal, "SIGINT");
  } finally {
    cleanup();
  }
});
