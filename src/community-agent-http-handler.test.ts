import assert from "node:assert/strict";
import test from "node:test";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const credential = "psza_" + "a".repeat(43);
const serverId = "10000000-0000-4000-8000-000000000001";
const generation = "30000000-0000-4000-8000-000000000003";
const commandId = "40000000-0000-4000-8000-000000000004";

function makeHandler(reportCommandResult: (input: Record<string, unknown>) => Promise<"updated" | "duplicate" | "not_found" | "conflict">) {
  const calls: Record<string, unknown>[] = [];
  const store = {
    async authenticateAgent() { return { communityServerId: serverId, credentialId: "20000000-0000-4000-8000-000000000002" }; },
    async consumeRateLimit() { return true; },
    async reportCommandResult(input: Record<string, unknown>) {
      calls.push(input);
      return reportCommandResult(input);
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  return { handler, calls };
}

function resultRequest(body: Record<string, unknown>): Request {
  return new Request(`https://api.example/v1/community-agent/commands/${commandId}/result`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("community Agent result rejects timestamps that the protocol does not persist", async () => {
  const { handler, calls } = makeHandler(async () => "updated");
  const response = await handler(resultRequest({
    processGeneration: generation,
    state: "succeeded",
    completedAt: "2026-12-20T09:00:00.000Z",
  }));

  assert.equal(response.status, 400);
  assert.deepEqual(calls, []);
});

test("community Agent result forwards only supported result fields", async () => {
  const { handler, calls } = makeHandler(async () => "updated");
  const response = await handler(resultRequest({
    processGeneration: generation,
    state: "succeeded",
    resultCode: "completed",
    safeMessage: "Operation completed.",
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{
    identity: {
      communityServerId: serverId,
      credentialId: "20000000-0000-4000-8000-000000000002",
    },
    processGeneration: generation,
    commandId,
    state: "succeeded",
    resultCode: "completed",
    safeMessage: "Operation completed.",
  }]);
});


test("community Agent result accepts explicit execution-boundary and indeterminate states", async () => {
  for (const state of ["executing", "execution_indeterminate", "expired"]) {
    const { handler, calls } = makeHandler(async () => "updated");
    const response = await handler(resultRequest({
      processGeneration: generation,
      state,
      resultCode: state,
    }));
    assert.equal(response.status, 200, state);
    assert.equal(calls.length, 1, state);
    assert.equal(calls[0]?.state, state, state);
  }
});


test("heartbeat stale-sequence response exposes the authenticated server sequence", async () => {
  const calls: unknown[] = [];
  const store = {
    async authenticateAgent() {
      return { communityServerId: serverId, credentialId: "20000000-0000-4000-8000-000000000002" };
    },
    async consumeRateLimit() { return true; },
    async heartbeat(identity: unknown, heartbeat: unknown) {
      calls.push({ identity, heartbeat });
      return { status: "stale_sequence", lastAcceptedSequence: "41" };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store, async authenticate() { return null; }, async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example"], getTrustedClientKey() { return "test-client"; },
  });
  const response = await handler(new Request("https://api.example/v1/community-agent/heartbeat", {
    method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify({ protocolVersion: 1, agentVersion: "1.0.0", processGeneration: generation, sequence: 9, serverProcessState: "running" }),
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "STALE_HEARTBEAT_SEQUENCE", lastAcceptedSequence: "41" });
  assert.equal(calls.length, 1);
});


test("heartbeat rejects malformed optional fields instead of silently dropping them", async () => {
  const invalidFields: Array<Record<string, unknown>> = [
    { serverBuild: 7 },
    { currentMap: false },
    { currentMode: [] },
    { playerCount: "3" },
    { telemetry: { cpuPercent: "20" } },
    { telemetry: { memoryBytes: null } },
    { telemetry: { diskFreeBytes: true } },
  ];

  for (const optionalFields of invalidFields) {
    let heartbeatCalls = 0;
    const store = {
      async authenticateAgent() {
        return { communityServerId: serverId, credentialId: "20000000-0000-4000-8000-000000000002" };
      },
      async consumeRateLimit() { return true; },
      async heartbeat() {
        heartbeatCalls += 1;
        return { status: "accepted", serverTime: new Date().toISOString() };
      },
    } as unknown as PostgresCommunityAgentStore;
    const handler = createCommunityAgentHttpHandler({
      store, async authenticate() { return null; }, async verifyCsrf() { return false; },
      allowedOrigins: ["https://owner.example"], getTrustedClientKey() { return "test-client"; },
    });
    const response = await handler(new Request("https://api.example/v1/community-agent/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({
        protocolVersion: 1,
        agentVersion: "1.0.0",
        processGeneration: generation,
        sequence: 9,
        serverProcessState: "running",
        ...optionalFields,
      }),
    }));

    assert.equal(response.status, 400, JSON.stringify(optionalFields));
    assert.equal(heartbeatCalls, 0, "invalid payload must not reach the store");
  }
});


test("community Agent ACK returns the persisted accepted or rejected state", async () => {
  for (const state of ["accepted", "rejected"] as const) {
    const calls: Record<string, unknown>[] = [];
    const store = {
      async authenticateAgent() {
        return { communityServerId: serverId, credentialId: "20000000-0000-4000-8000-000000000002" };
      },
      async consumeRateLimit() { return true; },
      async acknowledgeCommand(input: Record<string, unknown>) {
        calls.push(input);
        return "updated" as const;
      },
    } as unknown as PostgresCommunityAgentStore;
    const handler = createCommunityAgentHttpHandler({
      store, async authenticate() { return null; }, async verifyCsrf() { return false; },
      allowedOrigins: ["https://owner.example"], getTrustedClientKey() { return "test-client"; },
    });
    const response = await handler(new Request(`https://api.example/v1/community-agent/commands/${commandId}/ack`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({
        processGeneration: generation,
        state,
        ...(state === "rejected" ? { reasonCode: "unsupported_operation" } : {}),
      }),
    }));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: state });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.accepted, state === "accepted");
  }
});

test("community Agent ACK preserves duplicate as a distinct response state", async () => {
  const store = {
    async authenticateAgent() {
      return { communityServerId: serverId, credentialId: "20000000-0000-4000-8000-000000000002" };
    },
    async consumeRateLimit() { return true; },
    async acknowledgeCommand() { return "duplicate" as const; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store, async authenticate() { return null; }, async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example"], getTrustedClientKey() { return "test-client"; },
  });
  const response = await handler(new Request(`https://api.example/v1/community-agent/commands/${commandId}/ack`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify({ processGeneration: generation, state: "rejected", reasonCode: "unsupported_operation" }),
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "duplicate" });
});
