import assert from "node:assert/strict";
import test from "node:test";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const generation = "30000000-0000-4000-8000-000000000003";
const token = "psza_" + "A".repeat(43);
const digest = "a".repeat(64);
const ownerSession = {
  accountId: "account-test",
  sessionBindingSecret: "s".repeat(64),
  transport: "bearer",
} as AuthenticatedSessionRequest;

function request(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://api.example" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function handler(store: Record<string, unknown>, owner = false) {
  return createCommunityAgentHttpHandler({
    store: store as unknown as PostgresCommunityAgentStore,
    authenticate: async () => owner ? ownerSession : null,
    verifyCsrf: async () => true,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "203.0.113.10",
  });
}

test("command poll returns a queued command without waiting for the long-poll deadline", async () => {
  const command = {
    commandId: "40000000-0000-4000-8000-000000000004",
    communityServerId: serverId,
    operation: "server.start",
    issuedAt: "2026-12-18T00:00:00.000Z",
    expiresAt: "2026-12-18T00:02:00.000Z",
    idempotencyKey: "start-1",
    parameters: {},
    protocolVersion: 1,
  };
  const app = handler({
    consumeRateLimit: async () => true,
    authenticateAgent: async () => ({ communityServerId: serverId, credentialId }),
    pollCommand: async () => command,
  });
  const response = await app(request("/v1/community-agent/commands/poll", {
    protocolVersion: 1,
    processGeneration: generation,
  }, { authorization: "Bearer " + token }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { commands: [command] });
});

test("command poll stops when the credential is revoked during a long poll", async () => {
  const app = handler({
    consumeRateLimit: async () => true,
    authenticateAgent: async () => ({ communityServerId: serverId, credentialId }),
    pollCommand: async () => "credential_revoked",
  });
  const response = await app(request("/v1/community-agent/commands/poll", {
    protocolVersion: 1,
    processGeneration: generation,
  }, { authorization: "Bearer " + token }));
  assert.equal(response.status, 401);
  const body = await response.json() as { errorCode: string; message: string; requestId: string };
  assert.equal(body.errorCode, "AGENT_CREDENTIAL_INVALID");
  assert.equal(body.message, "The request could not be completed.");
  assert.match(body.requestId, /^[0-9a-f-]{36}$/i);
});

test("owner can rotate an Agent credential and receives the new secret once", async () => {
  let rotation: unknown;
  const app = handler({
    consumeRateLimit: async () => true,
    createAgentToken: () => ({ token, digest, credentialId }),
    rotateAgentCredential: async (input: unknown) => { rotation = input; return "rotated"; },
  }, true);
  const response = await app(request(
    "/v1/community-servers/" + serverId + "/agent-credential/rotate",
    { confirm: true },
  ));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    status: "rotated",
    credentialId,
    agentCredential: token,
    protocolVersion: 1,
  });
  assert.deepEqual(rotation, {
    accountId: ownerSession.accountId,
    communityServerId: serverId,
    credentialId,
    tokenDigest: digest,
  });
});

test("owner command requires a bounded graceful timeout for stop and restart", async () => {
  let command: unknown;
  const app = handler({
    consumeRateLimit: async () => true,
    createOwnerCommand: async (input: unknown) => {
      command = input;
      return { commandId: "40000000-0000-4000-8000-000000000004", status: "queued" };
    },
  }, true);
  const invalid = await app(request(
    "/v1/community-servers/" + serverId + "/commands",
    { operation: "server.restart" },
    { "idempotency-key": "restart-1" },
  ));
  assert.equal(invalid.status, 400);

  const valid = await app(request(
    "/v1/community-servers/" + serverId + "/commands",
    { operation: "server.restart", parameters: { gracefulTimeoutSeconds: 30 } },
    { "idempotency-key": "restart-2" },
  ));
  assert.equal(valid.status, 202);
  assert.deepEqual((command as { parameters: unknown }).parameters, { gracefulTimeoutSeconds: 30 });
});


test("rate-limited Agent requests return the protocol error envelope and Retry-After", async () => {
  const app = handler({
    consumeRateLimit: async () => false,
    authenticateAgent: async () => ({ communityServerId: serverId, credentialId }),
  });
  const response = await app(request("/v1/community-agent/commands/poll", {
    protocolVersion: 1,
    processGeneration: generation,
  }, { authorization: "Bearer " + token }));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "60");
  const body = await response.json() as { errorCode: string; requestId: string };
  assert.equal(body.errorCode, "RATE_LIMITED");
  assert.match(body.requestId, /^[0-9a-f-]{36}$/i);
});


test("enrollment advertises the current heartbeat interval", async () => {
  const pairingCode = "pszp_" + "B".repeat(43);
  const app = handler({
    consumeRateLimit: async () => true,
    createAgentToken: () => ({ token, digest, credentialId }),
    redeemPairingChallenge: async () => ({
      communityServerId: serverId,
      credentialId,
      ownerAccountId: ownerSession.accountId,
    }),
  });
  const response = await app(request("/v1/community-agent/enroll", {
    protocolVersion: "1",
    pairingCode,
  }));
  assert.equal(response.status, 201);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.protocolVersion, 1);
  assert.equal(body.heartbeatIntervalSeconds, 15);
  assert.equal(body.communityServerId, serverId);
  assert.equal(body.agentCredential, token);
});


test("command poll rejects the removed acknowledgement cursor field", async () => {
  const app = handler({
    consumeRateLimit: async () => true,
    authenticateAgent: async () => ({ communityServerId: serverId, credentialId }),
  });
  const response = await app(request("/v1/community-agent/commands/poll", {
    protocolVersion: 1,
    processGeneration: generation,
    lastAcknowledgedSequence: 0,
  }, { authorization: "Bearer " + token }));
  assert.equal(response.status, 400);
  const body = await response.json() as { errorCode: string; requestId: string };
  assert.equal(body.errorCode, "INVALID_REQUEST_BODY");
  assert.match(body.requestId, /^[0-9a-f-]{36}$/i);
});
