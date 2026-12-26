import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { CommunityAgentCommand } from "./postgres-community-agent-store.js";
import type { CommunityAgentHeartbeatInput } from "./community-agent-http-client.js";
import { CommunityAgentRuntimeLoop } from "./community-agent-runtime-loop.js";

const heartbeat: CommunityAgentHeartbeatInput = {
  agentVersion: "1.0.0",
  serverProcessState: "running",
};

function command(): CommunityAgentCommand {
  return {
    commandId: randomUUID(),
    communityServerId: randomUUID(),
    operation: "server.start",
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    idempotencyKey: randomUUID(),
    parameters: {},
    protocolVersion: 1,
  };
}

test("runtime loop runs heartbeat independently and recovers before each poll", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  let polls = 0;
  const item = command();
  const loop = new CommunityAgentRuntimeLoop({
    client: {
      async heartbeat() {
        events.push("heartbeat");
        return { serverTime: new Date().toISOString(), nextHeartbeatSeconds: 1 };
      },
      async poll(waitSeconds) {
        assert.equal(waitSeconds, 0);
        polls += 1;
        events.push("poll:" + polls);
        if (polls === 1) return item;
        controller.abort();
        return null;
      },
    },
    processor: {
      async recover() { events.push("recover"); },
      async processDelivered(received) {
        assert.equal(received.commandId, item.commandId);
        events.push("process");
        return "completed";
      },
    },
    async getHeartbeatSnapshot() {
      events.push("snapshot");
      return heartbeat;
    },
  }, { pollWaitSeconds: 0, retryBaseMs: 100, retryMaxMs: 500 });

  await loop.run(controller.signal);
  assert.ok(events.includes("heartbeat"));
  assert.ok(events.includes("snapshot"));
  assert.equal(events.filter(event => event === "process").length, 1);
  assert.equal(events.filter(event => event === "recover").length, 2);
  assert.ok(events.indexOf("snapshot") < events.indexOf("heartbeat"));
  assert.ok(events.indexOf("recover") < events.indexOf("poll:1"));
  assert.ok(events.indexOf("poll:1") < events.indexOf("process"));
});

test("runtime loop retries transient heartbeat and polling errors with bounded backoff", async () => {
  const controller = new AbortController();
  let heartbeatCalls = 0;
  let pollCalls = 0;
  let recoverCalls = 0;
  const reportedErrors: string[] = [];
  const loop = new CommunityAgentRuntimeLoop({
    client: {
      async heartbeat() {
        heartbeatCalls += 1;
        if (heartbeatCalls === 1) throw new Error("temporary heartbeat failure");
        return { serverTime: new Date().toISOString(), nextHeartbeatSeconds: 1 };
      },
      async poll() {
        pollCalls += 1;
        if (pollCalls === 1) throw new Error("temporary poll failure");
        controller.abort();
        return null;
      },
    },
    processor: {
      async recover() { recoverCalls += 1; },
      async processDelivered() { return "completed"; },
    },
    async getHeartbeatSnapshot() { return heartbeat; },
    onError(loopName, code) { reportedErrors.push(loopName + ":" + code); },
  }, { pollWaitSeconds: 0, retryBaseMs: 100, retryMaxMs: 200 });

  await loop.run(controller.signal);
  assert.equal(heartbeatCalls, 2);
  assert.equal(pollCalls, 2);
  assert.equal(recoverCalls, 2);
  assert.ok(reportedErrors.includes("heartbeat:UNEXPECTED_ERROR"));
  assert.ok(reportedErrors.includes("command:UNEXPECTED_ERROR"));
});

test("runtime loop exits immediately for an already-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const loop = new CommunityAgentRuntimeLoop({
    client: {
      async heartbeat() { calls += 1; return { serverTime: new Date().toISOString(), nextHeartbeatSeconds: 1 }; },
      async poll() { calls += 1; return null; },
    },
    processor: {
      async recover() { calls += 1; },
      async processDelivered() { calls += 1; return "completed"; },
    },
    async getHeartbeatSnapshot() { calls += 1; return heartbeat; },
  });
  await loop.run(controller.signal);
  assert.equal(calls, 0);
});

test("runtime loop rejects unsafe poll and retry bounds", () => {
  const dependencies = {
    client: {
      async heartbeat() { return { serverTime: new Date().toISOString(), nextHeartbeatSeconds: 1 }; },
      async poll() { return null; },
    },
    processor: {
      async recover() {},
      async processDelivered() { return "completed" as const; },
    },
    async getHeartbeatSnapshot() { return heartbeat; },
  };
  assert.throws(() => new CommunityAgentRuntimeLoop(dependencies, { pollWaitSeconds: 26 }), /poll wait/);
  assert.throws(() => new CommunityAgentRuntimeLoop(dependencies, { retryBaseMs: 50 }), /retry bounds/);
  assert.throws(() => new CommunityAgentRuntimeLoop(dependencies, { retryBaseMs: 100, retryMaxMs: 99 }), /retry bounds/);
});
