import assert from "node:assert/strict";
import test from "node:test";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const pairingCode = "pszp_" + "p".repeat(43);
const agentCredential = "psza_" + "a".repeat(43);
const enrollmentIdempotencyKey = "6a0c8d6e-2a31-4d6e-9b8d-2a6f5b1a2c3d";

function request(body: Record<string, unknown>): Request {
  return new Request("https://api.example.test/v1/community-agent/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function handlerWithStore(store: Record<string, unknown>) {
  return createCommunityAgentHttpHandler({
    store: store as unknown as PostgresCommunityAgentStore,
    authenticate: async () => null,
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example.test"],
    getTrustedClientKey: () => "test-client",
  });
}

test("Community Agent enrollment requires a client-persisted credential and idempotency key", async () => {
  let redeemCalls = 0;
  const store = {
    consumeRateLimit: async () => true,
    redeemPairingChallenge: async (input: {
      codeDigest: string;
      enrollmentIdempotencyKey: string;
      communityServerId: string;
      credentialId: string;
      tokenDigest: string;
    }) => {
      redeemCalls += 1;
      assert.equal(input.enrollmentIdempotencyKey, enrollmentIdempotencyKey);
      assert.equal(input.codeDigest.length, 64);
      assert.equal(input.tokenDigest.length, 64);
      return {
        status: redeemCalls === 1 ? "enrolled" : "existing",
        communityServerId: "a1b2c3d4-e5f6-4789-8123-456789abcdef",
        credentialId: "b1c2d3e4-f5a6-4789-8123-456789abcdef",
        ownerAccountId: "owner-a",
      } as const;
    },
  };
  const handler = handlerWithStore(store);

  const body = {
    protocolVersion: "1",
    pairingCode,
    enrollmentIdempotencyKey,
    agentCredential,
  };
  const first = await handler(request(body));
  assert.equal(first.status, 201);
  const firstJson = await first.json() as Record<string, unknown>;
  assert.equal(Object.hasOwn(firstJson, "agentCredential"), false);
  assert.equal(firstJson.communityServerId, "a1b2c3d4-e5f6-4789-8123-456789abcdef");

  const retry = await handler(request(body));
  assert.equal(retry.status, 200);
  const retryJson = await retry.json() as Record<string, unknown>;
  assert.deepEqual(retryJson, firstJson);
  assert.equal(redeemCalls, 2);

  const invalid = await handler(request({
    protocolVersion: "1",
    pairingCode,
  }));
  assert.equal(invalid.status, 400);
  assert.equal(redeemCalls, 2);
});

test("Community Agent enrollment rejects idempotency conflicts and superseded credentials", async () => {
  for (const status of ["conflict", "superseded"] as const) {
    const handler = handlerWithStore({
      consumeRateLimit: async () => true,
      redeemPairingChallenge: async () => ({
        status,
        communityServerId: "a1b2c3d4-e5f6-4789-8123-456789abcdef",
        credentialId: "b1c2d3e4-f5a6-4789-8123-456789abcdef",
        ownerAccountId: "owner-a",
      }),
    });
    const response = await handler(request({
      protocolVersion: "1",
      pairingCode,
      enrollmentIdempotencyKey,
      agentCredential,
    }));
    assert.equal(response.status, 409);
    const result = await response.json() as { error: string };
    assert.equal(
      result.error,
      status === "conflict" ? "ENROLLMENT_IDEMPOTENCY_CONFLICT" : "ENROLLMENT_CREDENTIAL_SUPERSEDED",
    );
  }
});

test("Agent last-used metadata is written only after rate limiting and body validation", async () => {
  const events: string[] = [];
  const store = {
    authenticateAgent: async () => {
      events.push("authenticate");
      return {
        communityServerId: "a1b2c3d4-e5f6-4789-8123-456789abcdef",
        credentialId: "b1c2d3e4-f5a6-4789-8123-456789abcdef",
      };
    },
    consumeRateLimit: async () => {
      events.push("rate-limit");
      return true;
    },
    touchAgentCredential: async () => {
      events.push("touch");
      return true;
    },
    heartbeat: async () => {
      events.push("heartbeat");
      return { status: "accepted", serverTime: "2026-12-18T20:00:00.000Z" };
    },
  };
  const handler = handlerWithStore(store);
  const valid = new Request("https://api.example.test/v1/community-agent/heartbeat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${agentCredential}`,
    },
    body: JSON.stringify({
      protocolVersion: 1,
      agentVersion: "1.0.0",
      processGeneration: "c1b2c3d4-e5f6-4789-8123-456789abcdef",
      sequence: 1,
      serverProcessState: "running",
    }),
  });
  const response = await handler(valid);
  assert.equal(response.status, 200);
  assert.deepEqual(events, ["authenticate", "rate-limit", "touch", "heartbeat"]);

  events.length = 0;
  const invalid = new Request("https://api.example.test/v1/community-agent/heartbeat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${agentCredential}`,
    },
    body: JSON.stringify({ protocolVersion: 1 }),
  });
  const invalidResponse = await handler(invalid);
  assert.equal(invalidResponse.status, 400);
  assert.deepEqual(events, ["authenticate", "rate-limit"]);
});
