import assert from "node:assert/strict";
import test from "node:test";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const generation = "30000000-0000-4000-8000-000000000003";
const command = {
  commandId: "40000000-0000-4000-8000-000000000004",
  communityServerId: serverId,
  operation: "server.status.refresh" as const,
  issuedAt: "2026-12-26T00:00:00.000Z",
  expiresAt: "2026-12-26T00:02:00.000Z",
  idempotencyKey: "status-1",
  parameters: {},
  protocolVersion: 1 as const,
};

function setup(poll: () => Promise<typeof command | null | "stale_generation">) {
  const store = {
    async authenticateAgent() { return { communityServerId: serverId, credentialId }; },
    async consumeRateLimit() { return true; },
    pollCommand: poll,
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => null,
    verifyCsrf: async () => false,
    allowedOrigins: ["https://game.example"],
    getTrustedClientKey: () => "trusted-test-client",
  });
  const request = (body: unknown, signal?: AbortSignal) => new Request(
    "https://api.example/v1/community-agent/commands/poll",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer psza_" + "A".repeat(43),
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
  );
  return { handler, request };
}

test("poll remains immediate when waitSeconds is omitted", async () => {
  let calls = 0;
  const { handler, request } = setup(async () => { calls++; return null; });
  const response = await handler(request({ protocolVersion: 1, processGeneration: generation }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { commands: [] });
  assert.equal(calls, 1);
});

test("long poll returns a command that arrives during the wait", async () => {
  let calls = 0;
  const { handler, request } = setup(async () => ++calls === 1 ? null : command);
  const response = await handler(request({
    protocolVersion: 1, processGeneration: generation, waitSeconds: 2,
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { commands: [command] });
  assert.equal(calls, 2);
});

test("long poll stops waiting when the HTTP request is aborted", async () => {
  let calls = 0;
  const controller = new AbortController();
  const { handler, request } = setup(async () => { calls++; return null; });
  const pending = handler(request({
    protocolVersion: 1, processGeneration: generation, waitSeconds: 25,
  }, controller.signal));
  await new Promise(resolve => setTimeout(resolve, 25));
  controller.abort();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { commands: [] });
  assert.equal(calls, 1);
});

test("poll rejects wait durations above the 25-second ceiling", async () => {
  const { handler, request } = setup(async () => null);
  const response = await handler(request({
    protocolVersion: 1, processGeneration: generation, waitSeconds: 26,
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
});

test("poll rejects a stale process generation during long polling", async () => {
  const { handler, request } = setup(async () => "stale_generation");
  const response = await handler(request({
    protocolVersion: 1, processGeneration: generation, waitSeconds: 1,
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "STALE_PROCESS_GENERATION" });
});
