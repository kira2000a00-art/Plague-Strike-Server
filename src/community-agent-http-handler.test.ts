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

test("owner server list requires a cookie-authenticated, CSRF-verified owner session", async () => {
  const accountId = "owner-account-1";
  const listed = [{
    communityServerId: serverId,
    name: "Test VPS",
    createdAt: "2026-12-25T00:00:00.000Z",
    revokedAt: null,
    agentVersion: "1.0.0",
    serverProcessState: "running",
    serverBuild: "test-build",
    currentMap: "psz_test",
    currentMode: "containment",
    playerCount: 4,
    lastSeenAt: "2026-12-25T00:00:10.000Z",
    heartbeatFresh: true,
    agentCredentialActive: true,
    publicListing: {
      enabled: false, address: null, gamePort: null, queryPort: null,
      maxPlayers: null, region: "unknown", passwordProtected: false, tags: [],
    },
  }];
  const rateCalls: unknown[] = [];
  const ownerCalls: string[] = [];
  const store = {
    async consumeRateLimit(input: unknown) { rateCalls.push(input); return true; },
    async listOwnerServers(value: string) { ownerCalls.push(value); return listed; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() {
      return { accountId, sessionBindingSecret: "s".repeat(64), transport: "cookie" };
    },
    async verifyCsrf(request: Request) { assert.equal(request.headers.get("x-psz-csrf"), "csrf-token"); return true; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  const response = await handler(new Request("https://api.example/v1/community-servers/owned", {
    method: "GET",
    headers: { origin: "https://manager.example", cookie: "__Host-psz_session=session", "x-psz-csrf": "csrf-token" },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { servers: listed });
  assert.deepEqual(ownerCalls, [accountId]);
  assert.deepEqual(rateCalls, [{
    scopeType: "account", scopeValue: accountId, action: "owner_list", maxRequests: 60,
  }]);
});

test("owner server list rejects missing session", async () => {
  const store = {
    async consumeRateLimit() { return true; },
    async listOwnerServers() { throw new Error("must not query without a valid request"); },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() { return null; },
    async verifyCsrf() { return false; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  const missing = await handler(new Request("https://api.example/v1/community-servers/owned", {
    headers: { origin: "https://manager.example" },
  }));
  assert.equal(missing.status, 401);
});

test("owner server list rejects query parameters after session validation", async () => {
  const store = {
    async consumeRateLimit() { return true; },
    async listOwnerServers() { throw new Error("must not query with unexpected parameters"); },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() {
      return { accountId: "owner-account-1", sessionBindingSecret: "s".repeat(64), transport: "cookie" };
    },
    async verifyCsrf(request: Request) { return request.headers.get("x-psz-csrf") === "csrf-token"; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  const response = await handler(new Request("https://api.example/v1/community-servers/owned?owner=other-account", {
    method: "GET",
    headers: { origin: "https://manager.example", cookie: "__Host-psz_session=session", "x-psz-csrf": "csrf-token" },
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_QUERY" });
});

test("owner can update only their own public listing with CSRF and rate limiting", async () => {
  const accountId = "owner-account-1";
  const updates: unknown[] = [];
  const rateCalls: unknown[] = [];
  const store = {
    async consumeRateLimit(input: unknown) { rateCalls.push(input); return true; },
    async updateOwnerServerListing(input: unknown) { updates.push(input); return true; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() {
      return { accountId, sessionBindingSecret: "s".repeat(64), transport: "cookie" };
    },
    async verifyCsrf(request: Request) {
      return request.headers.get("x-psz-csrf") === "csrf-token";
    },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  const listing = {
    enabled: true,
    address: "game.example.com",
    gamePort: 27015,
    queryPort: 27016,
    maxPlayers: 32,
    region: "europe",
    passwordProtected: false,
    tags: ["containment", "community"],
  };
  const response = await handler(new Request(`https://api.example/v1/community-servers/${serverId}/listing`, {
    method: "PUT",
    headers: {
      origin: "https://manager.example",
      cookie: "__Host-psz_session=session",
      "x-psz-csrf": "csrf-token",
      "content-type": "application/json",
    },
    body: JSON.stringify(listing),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { updated: true });
  assert.deepEqual(updates, [{
    accountId,
    communityServerId: serverId,
    listing,
  }]);
  assert.deepEqual(rateCalls, [{
    scopeType: "account", scopeValue: accountId, action: "owner_update", maxRequests: 30,
  }]);
});

test("owner listing update rejects private addresses and incomplete enabled listings", async () => {
  let updateCalls = 0;
  const store = {
    async consumeRateLimit() { return true; },
    async updateOwnerServerListing() { updateCalls++; return true; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() {
      return { accountId: "owner-account-1", sessionBindingSecret: "s".repeat(64), transport: "cookie" };
    },
    async verifyCsrf(request: Request) { return request.headers.get("x-psz-csrf") === "csrf-token"; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  const base = {
    enabled: true, address: "127.0.0.1", gamePort: 27015, queryPort: null,
    maxPlayers: 32, region: "europe", passwordProtected: false, tags: [],
  };
  const privateAddress = await handler(new Request(`https://api.example/v1/community-servers/${serverId}/listing`, {
    method: "PUT",
    headers: { origin: "https://manager.example", cookie: "__Host-psz_session=session", "x-psz-csrf": "csrf-token", "content-type": "application/json" },
    body: JSON.stringify(base),
  }));
  assert.equal(privateAddress.status, 400);

  const incomplete = await handler(new Request(`https://api.example/v1/community-servers/${serverId}/listing`, {
    method: "PUT",
    headers: { origin: "https://manager.example", cookie: "__Host-psz_session=session", "x-psz-csrf": "csrf-token", "content-type": "application/json" },
    body: JSON.stringify({ ...base, address: null }),
  }));
  assert.equal(incomplete.status, 400);
  assert.equal(updateCalls, 0);
});

test("owner listing update returns not found for servers outside the authenticated account", async () => {
  const store = {
    async consumeRateLimit() { return true; },
    async updateOwnerServerListing() { return false; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    async authenticate() {
      return { accountId: "owner-account-1", sessionBindingSecret: "s".repeat(64), transport: "cookie" };
    },
    async verifyCsrf(request: Request) { return request.headers.get("x-psz-csrf") === "csrf-token"; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey() { return "test-client"; },
  });
  const response = await handler(new Request(`https://api.example/v1/community-servers/${serverId}/listing`, {
    method: "PUT",
    headers: { origin: "https://manager.example", cookie: "__Host-psz_session=session", "x-psz-csrf": "csrf-token", "content-type": "application/json" },
    body: JSON.stringify({
      enabled: false, address: null, gamePort: null, queryPort: null,
      maxPlayers: null, region: "unknown", passwordProtected: false, tags: [],
    }),
  }));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "COMMUNITY_SERVER_NOT_FOUND" });
});
