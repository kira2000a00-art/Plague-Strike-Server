import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import { CommunityAgentHttpClient } from "./community-agent-http-client.js";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

test("Community Agent HTTP client and server handler agree on heartbeat, poll, ACK and result contracts", async () => {
  const token = "psza_" + "c".repeat(43);
  const identity = { communityServerId: randomUUID(), credentialId: randomUUID() };
  const processGeneration = randomUUID();
  const commandId = randomUUID();
  const now = Date.now();
  const command = {
    commandId,
    communityServerId: identity.communityServerId,
    operation: "server.restart" as const,
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString(),
    idempotencyKey: "integration-restart-1",
    parameters: {},
    protocolVersion: 1 as const,
  };
  let commandStatus = "delivered";
  let pollCount = 0;
  const transitions: string[] = [];

  const store = {
    async authenticateAgent(receivedToken: string) {
      return receivedToken === token ? identity : null;
    },
    async consumeRateLimit() { return true; },
    async heartbeat(_identity: unknown, heartbeat: { processGeneration: string; sequence: number }) {
      assert.equal(heartbeat.processGeneration, processGeneration);
      assert.equal(heartbeat.sequence, 1);
      transitions.push("heartbeat");
      return { status: "accepted" as const, serverTime: new Date().toISOString() };
    },
    async pollCommand(_identity: unknown, generation: string) {
      assert.equal(generation, processGeneration);
      pollCount += 1;
      return pollCount === 1 ? command : null;
    },
    async acknowledgeCommand(input: { commandId: string; accepted: boolean; processGeneration: string }) {
      assert.equal(input.commandId, commandId);
      assert.equal(input.processGeneration, processGeneration);
      if (!input.accepted) return "conflict" as const;
      if (commandStatus === "accepted") return "duplicate" as const;
      if (commandStatus !== "delivered") return "conflict" as const;
      commandStatus = "accepted";
      transitions.push("ack:accepted");
      return "updated" as const;
    },
    async reportCommandResult(input: { commandId: string; state: "running" | "succeeded" | "failed"; processGeneration: string }) {
      assert.equal(input.commandId, commandId);
      assert.equal(input.processGeneration, processGeneration);
      if (commandStatus === input.state) return "duplicate" as const;
      if (input.state === "running" && commandStatus === "accepted") {
        commandStatus = "running";
        transitions.push("result:running");
        return "updated" as const;
      }
      if (input.state === "succeeded" && commandStatus === "running") {
        commandStatus = "succeeded";
        transitions.push("result:succeeded");
        return "updated" as const;
      }
      return "conflict" as const;
    },
  } as unknown as PostgresCommunityAgentStore;

  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example.test"],
    getTrustedClientKey() { return "integration-client"; },
  });
  const fetcher: typeof fetch = async (input, init) => handler(new Request(input, init));
  const client = new CommunityAgentHttpClient({
    apiOrigin: "https://api.example.test",
    agentCredential: token,
    processGeneration,
    fetcher,
  });

  const heartbeat = await client.heartbeat({
    agentVersion: "0.1.0",
    serverProcessState: "running",
  });
  assert.equal(heartbeat.nextHeartbeatSeconds, 15);

  const polled = await client.poll(0);
  assert.equal(polled?.commandId, commandId);
  assert.equal(await client.acknowledge(commandId, "accepted"), "accepted");
  assert.equal(await client.reportResult({ commandId, state: "running" }), "accepted");
  assert.equal(await client.reportResult({
    commandId,
    state: "succeeded",
    resultCode: "operation_completed",
    safeMessage: "Dedicated server restarted and verified.",
  }), "accepted");
  assert.equal(await client.reportResult({
    commandId,
    state: "succeeded",
    resultCode: "operation_completed",
    safeMessage: "Dedicated server restarted and verified.",
  }), "duplicate");

  assert.deepEqual(transitions, [
    "heartbeat",
    "ack:accepted",
    "result:running",
    "result:succeeded",
  ]);
  assert.equal(commandStatus, "succeeded");

  for (const invalidOptionalField of [
    { playerCount: "0" },
    { playerCount: -1 },
    { playerCount: 1.5 },
    { playerCount: 513 },
    { serverBuild: 123 },
    { serverBuild: "bad build" },
    { currentMap: "map with spaces" },
    { currentMode: "mode/invalid" },
    { agentVersion: "invalid version" },
    { processGeneration: "not-a-uuid" },
    { sequence: -1 },
    { sequence: 1.5 },
    { serverProcessState: "online" },
    { telemetry: { cpuPercent: "4.5" } },
    { telemetry: { cpuPercent: 101 } },
    { telemetry: { cpuPercent: -0.1 } },
    { telemetry: { memoryBytes: 1.5 } },
    { telemetry: { memoryBytes: -1 } },
    { telemetry: { diskFreeBytes: 1.5 } },
    { telemetry: { diskFreeBytes: -1 } },
    { telemetry: { unexpectedMetric: 1 } },
  ]) {
    const response = await handler(new Request("https://api.example.test/v1/community-agent/heartbeat", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        protocolVersion: 1,
        agentVersion: "0.1.0",
        processGeneration,
        sequence: 1,
        serverProcessState: "running",
        ...invalidOptionalField,
      }),
    }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }
  assert.equal(transitions.filter(transition => transition === "heartbeat").length, 1);
});


test("Community Agent result endpoint rejects unsupported timestamps instead of silently ignoring them", async () => {
  const token = "psza_" + "e".repeat(43);
  const identity = { communityServerId: randomUUID(), credentialId: randomUUID() };
  const processGeneration = randomUUID();
  const commandId = randomUUID();
  let resultCalls = 0;
  const handler = createCommunityAgentHttpHandler({
    store: {
      async authenticateAgent(receivedToken: string) {
        return receivedToken === token ? identity : null;
      },
      async consumeRateLimit() { return true; },
      async reportCommandResult() {
        resultCalls += 1;
        return "updated" as const;
      },
    } as unknown as PostgresCommunityAgentStore,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example.test"],
    getTrustedClientKey() { return "timestamp-contract-test"; },
  });

  for (const unsupportedTimestamp of ["startedAt", "completedAt"] as const) {
    const response = await handler(new Request(
      `https://api.example.test/v1/community-agent/commands/${commandId}/result`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          processGeneration,
          state: "succeeded",
          [unsupportedTimestamp]: new Date().toISOString(),
        }),
      },
    ));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }

  assert.equal(resultCalls, 0);
});


test("Community Agent result endpoint rejects unsafe or oversized safeMessage before store access", async () => {
  const token = "psza_" + "d".repeat(43);
  const identity = { communityServerId: randomUUID(), credentialId: randomUUID() };
  const commandId = randomUUID();
  let resultCalls = 0;
  const store = {
    async authenticateAgent(value: string) { return value === token ? identity : null; },
    async consumeRateLimit() { return true; },
    async reportCommandResult() { resultCalls += 1; return "updated" as const; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example.test"],
    getTrustedClientKey() { return "safe-message-test"; },
  });
  for (const safeMessage of ["\t", "\n", "\r", "\u0000", "x".repeat(1001)]) {
    const response = await handler(new Request(`https://api.example.test/v1/community-agent/commands/${commandId}/result`, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ processGeneration: randomUUID(), state: "failed", safeMessage }),
    }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }
  assert.equal(resultCalls, 0);
});


test("Community Agent ACK and result endpoints reject malformed result codes before store access", async () => {
  const token = "psza_" + "f".repeat(43);
  const identity = { communityServerId: randomUUID(), credentialId: randomUUID() };
  const processGeneration = randomUUID();
  const commandId = randomUUID();
  let ackCalls = 0;
  let resultCalls = 0;
  const handler = createCommunityAgentHttpHandler({
    store: {
      async authenticateAgent(value: string) { return value === token ? identity : null; },
      async consumeRateLimit() { return true; },
      async acknowledgeCommand() { ackCalls += 1; return "updated" as const; },
      async reportCommandResult() { resultCalls += 1; return "updated" as const; },
    } as unknown as PostgresCommunityAgentStore,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example.test"],
    getTrustedClientKey() { return "result-code-contract-test"; },
  });

  for (const reasonCode of ["UpperCase", "has-hyphen", "has space", "x".repeat(65)]) {
    const response = await handler(new Request(
      `https://api.example.test/v1/community-agent/commands/${commandId}/ack`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ processGeneration, state: "rejected", reasonCode }),
      },
    ));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }

  for (const resultCode of ["UpperCase", "has-hyphen", "has space", "x".repeat(65)]) {
    const response = await handler(new Request(
      `https://api.example.test/v1/community-agent/commands/${commandId}/result`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ processGeneration, state: "failed", resultCode }),
      },
    ));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }

  assert.equal(ackCalls, 0);
  assert.equal(resultCalls, 0);
});

test("Community Agent poll endpoint rejects unsupported lastAcknowledgedSequence before store access", async () => {
  const token = "psza_" + "g".repeat(43);
  const identity = { communityServerId: randomUUID(), credentialId: randomUUID() };
  const processGeneration = randomUUID();
  let pollCalls = 0;
  const handler = createCommunityAgentHttpHandler({
    store: {
      async authenticateAgent(value: string) { return value === token ? identity : null; },
      async consumeRateLimit() { return true; },
      async pollCommand() { pollCalls += 1; return null; },
    } as unknown as PostgresCommunityAgentStore,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example.test"],
    getTrustedClientKey() { return "poll-sequence-contract-test"; },
  });

  const response = await handler(new Request(
    "https://api.example.test/v1/community-agent/commands/poll",
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        protocolVersion: 1,
        processGeneration,
        lastAcknowledgedSequence: 0,
        waitSeconds: 0,
      }),
    },
  ));

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(pollCalls, 0);
});
