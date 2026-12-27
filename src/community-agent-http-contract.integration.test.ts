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
    { serverBuild: 123 },
    { telemetry: { cpuPercent: "4.5" } },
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
});


test("Community Agent HTTP handler rejects oversized, malformed and non-UTF-8 JSON bodies", async () => {
  const token = "psza_" + "d".repeat(43);
  let heartbeatCalls = 0;
  const handler = createCommunityAgentHttpHandler({
    store: {
      async authenticateAgent(receivedToken: string) {
        return receivedToken === token
          ? { communityServerId: randomUUID(), credentialId: randomUUID() }
          : null;
      },
      async consumeRateLimit() { return true; },
      async heartbeat() {
        heartbeatCalls += 1;
        return { status: "accepted" as const, serverTime: new Date().toISOString() };
      },
    } as unknown as PostgresCommunityAgentStore,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://owner.example.test"],
    getTrustedClientKey() { return "body-limit-test"; },
  });

  const endpoint = "https://api.example.test/v1/community-agent/heartbeat";
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
  const oversizedRequest = new Request(endpoint, {
    method: "POST",
    headers,
    body: " ".repeat(16 * 1024 + 1),
  });
  // Exercise the streaming byte counter rather than relying on Content-Length.
  assert.equal(oversizedRequest.headers.has("content-length"), false);
  const oversized = await handler(oversizedRequest);
  assert.equal(oversized.status, 400);
  assert.deepEqual(await oversized.json(), { error: "INVALID_REQUEST_BODY" });

  const malformed = await handler(new Request(endpoint, {
    method: "POST",
    headers,
    body: "{",
  }));
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "INVALID_REQUEST_BODY" });

  const invalidUtf8 = await handler(new Request(endpoint, {
    method: "POST",
    headers,
    body: new Blob([new Uint8Array([0xff, 0xfe, 0xfd])]),
  }));
  assert.equal(invalidUtf8.status, 400);
  assert.deepEqual(await invalidUtf8.json(), { error: "INVALID_REQUEST_BODY" });

  const oversizedDeclaration = await handler(new Request(endpoint, {
    method: "POST",
    headers: { ...headers, "content-length": String(16 * 1024 + 1) },
    body: "{}",
  }));
  assert.equal(oversizedDeclaration.status, 400);
  assert.deepEqual(await oversizedDeclaration.json(), { error: "INVALID_REQUEST_BODY" });

  assert.equal(heartbeatCalls, 0);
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
