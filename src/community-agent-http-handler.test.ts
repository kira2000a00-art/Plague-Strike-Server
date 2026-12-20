import assert from "node:assert/strict";
import test from "node:test";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const generation = "30000000-0000-4000-8000-000000000003";
const commandId = "40000000-0000-4000-8000-000000000004";
const token = "psza_" + "A".repeat(43);

function setup() {
  const calls: unknown[] = [];
  const store = {
    async consumeRateLimit() { return true; },
    async authenticateAgent(value: string) {
      assert.equal(value, token);
      return { communityServerId: serverId, credentialId };
    },
    async reportCommandResult(input: unknown) {
      calls.push(input);
      return "updated" as const;
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://game.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  function request(body: Record<string, unknown>) {
    return new Request("https://api.example/v1/community-agent/commands/" + commandId + "/result", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  }
  return { handler, request, calls };
}

test("Agent result rejects client-supplied timestamps instead of silently ignoring them", async () => {
  const { handler, request, calls } = setup();
  const response = await handler(request({
    processGeneration: generation,
    state: "succeeded",
    startedAt: "2026-12-20T10:00:00.000Z",
    completedAt: "2026-12-20T10:00:05.000Z",
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(calls.length, 0);
});

test("Agent result accepts supported fields and lets PostgreSQL own transition timestamps", async () => {
  const { handler, request, calls } = setup();
  const response = await handler(request({
    processGeneration: generation,
    state: "succeeded",
    resultCode: "completed",
    safeMessage: "Server operation completed.",
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "accepted" });
  assert.deepEqual(calls, [{
    identity: { communityServerId: serverId, credentialId },
    processGeneration: generation,
    commandId,
    state: "succeeded",
    resultCode: "completed",
    safeMessage: "Server operation completed.",
  }]);
});
