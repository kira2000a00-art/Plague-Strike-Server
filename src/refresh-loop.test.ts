import assert from "node:assert/strict";
import test from "node:test";
import {
  runServerDirectoryRefreshLoop,
  type RefreshOperation,
} from "./refresh-loop.js";

test("refresh loop runs immediately, then waits the configured success interval", async () => {
  const controller = new AbortController();
  const delays: number[] = [];
  let calls = 0;
  const refresh: RefreshOperation = async () => {
    calls += 1;
    if (calls === 2) controller.abort();
    return { status: "updated", serverCount: 3, generatedAt: calls };
  };

  await runServerDirectoryRefreshLoop({
    refresh,
    signal: controller.signal,
    intervalMs: 12_000,
    wait: async (milliseconds) => { delays.push(milliseconds); },
  });

  assert.equal(calls, 2);
  assert.deepEqual(delays, [12_000]);
});

test("failed refreshes use capped exponential backoff", async () => {
  const controller = new AbortController();
  const delays: number[] = [];
  let calls = 0;

  await runServerDirectoryRefreshLoop({
    signal: controller.signal,
    refresh: async () => {
      calls += 1;
      return { status: "failed", reason: "upstream" };
    },
    initialRetryMs: 1_000,
    maxRetryMs: 3_000,
    wait: async (milliseconds) => {
      delays.push(milliseconds);
      if (delays.length === 4) controller.abort();
    },
  });

  assert.equal(calls, 4);
  assert.deepEqual(delays, [1_000, 2_000, 3_000, 3_000]);
});

test("successful refresh resets retry backoff", async () => {
  const controller = new AbortController();
  const delays: number[] = [];
  let calls = 0;

  await runServerDirectoryRefreshLoop({
    signal: controller.signal,
    intervalMs: 9_000,
    initialRetryMs: 1_000,
    maxRetryMs: 8_000,
    refresh: async () => {
      calls += 1;
      if (calls === 3) controller.abort();
      return calls === 2
        ? { status: "updated", serverCount: 1, generatedAt: 2 }
        : { status: "failed", reason: "upstream" };
    },
    wait: async (milliseconds) => { delays.push(milliseconds); },
  });

  assert.deepEqual(delays, [1_000, 9_000]);
});

test("a thrown refresh error is retried instead of terminating the loop", async () => {
  const controller = new AbortController();
  const delays: number[] = [];
  let calls = 0;

  await runServerDirectoryRefreshLoop({
    signal: controller.signal,
    refresh: async () => {
      calls += 1;
      if (calls === 1) throw new Error("sensitive internal detail");
      controller.abort();
      return { status: "updated", serverCount: 0, generatedAt: 2 };
    },
    initialRetryMs: 700,
    wait: async (milliseconds) => { delays.push(milliseconds); },
  });

  assert.equal(calls, 2);
  assert.deepEqual(delays, [700]);
});

test("invalid timing configuration is rejected before refresh", async () => {
  const controller = new AbortController();
  let calls = 0;

  await assert.rejects(
    runServerDirectoryRefreshLoop({
      signal: controller.signal,
      refresh: async () => {
        calls += 1;
        return { status: "updated", serverCount: 0, generatedAt: 1 };
      },
      intervalMs: 0,
    }),
    RangeError,
  );
  assert.equal(calls, 0);
});

test("an aborted signal prevents the initial refresh", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;

  await runServerDirectoryRefreshLoop({
    signal: controller.signal,
    refresh: async () => {
      calls += 1;
      return { status: "updated", serverCount: 0, generatedAt: 1 };
    },
  });

  assert.equal(calls, 0);
});
