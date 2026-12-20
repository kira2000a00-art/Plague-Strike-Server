import test from "node:test";
import assert from "node:assert/strict";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "b5a64d52-65bc-4d37-a86e-ef55d2475e1a";
const credentialId = "9eec0c6d-34b4-45c5-8d68-4d7a9c2b2f1a";
const generation = "3b241101-e2bb-4255-8caf-4136c566a962";
const token = "psza_" + "A".repeat(43);

function makeHandler(storeOverrides: Record<string, unknown> = {}) {
  const calls: Array<{ identity: unknown; heartbeat: unknown }> = [];
  const store = {
    async authenticateAgent() { return { communityServerId: serverId, credentialId }; },
    async consumeRateLimit() { return true; },
    async heartbeat(identity: unknown, heartbeat: unknown) {
      calls.push({ identity, heartbeat });
      return { status: "accepted" as const, serverTime: "2026-12-19T12:00:00.000Z" };
    },
    ...storeOverrides,
  } as unknown as PostgresCommunityAgentStore;
  return {
    calls,
    handler: createCommunityAgentHttpHandler({
      store,
      authenticate: async () => null,
      verifyCsrf: async () => false,
      allowedOrigins: ["https://manager.example"],
      getTrustedClientKey: () => "test-client",
    }),
  };
}

test("Agent authentication is rate limited by trusted client before credential lookup", async () => {
  let authenticationCalls = 0;
  const rateLimitCalls: unknown[] = [];
  const { handler } = makeHandler({
    async authenticateAgent() {
      authenticationCalls += 1;
      return null;
    },
    async consumeRateLimit(input: unknown) {
      rateLimitCalls.push(input);
      return false;
    },
  });
  const response = await handler(request(listing));
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "RATE_LIMITED" });
  assert.equal(authenticationCalls, 0);
  assert.deepEqual(rateLimitCalls, [{
    scopeType: "client",
    scopeValue: "test-client",
    action: "agent_auth",
    maxRequests: 600,
  }]);
});

function request(publicListing: unknown): Request {
  return new Request("https://api.example/v1/community-agent/heartbeat", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      protocolVersion: 1,
      agentVersion: "0.1.0",
      processGeneration: generation,
      sequence: 7,
      serverProcessState: "running",
      serverBuild: "0.1.0",
      currentMap: "psz_city",
      currentMode: "containment",
      playerCount: 4,
      publicListing,
    }),
  });
}

const listing = {
  enabled: true,
  address: "game.example.org",
  gamePort: 27015,
  queryPort: 27016,
  maxPlayers: 16,
  region: "europe",
  passwordProtected: false,
  tags: ["community", "containment"],
};

test("Community Agent heartbeat accepts and forwards validated public listing metadata", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(request(listing));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: true,
    serverTime: "2026-12-19T12:00:00.000Z",
    nextHeartbeatSeconds: 15,
    commandPollAfterSeconds: 0,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.identity, { communityServerId: serverId, credentialId });
  assert.deepEqual((calls[0]!.heartbeat as { publicListing: unknown }).publicListing, listing);
});

test("Community Agent heartbeat rejects unknown public listing fields before persistence", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(request({ ...listing, steamServerId: "must-not-be-accepted" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(calls.length, 0);
});

test("Community Agent heartbeat rejects malformed public listing values", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(request({ ...listing, gamePort: "27015" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(calls.length, 0);
});


test("owner command endpoint authorizes the account and validates Agent-compatible parameters", async () => {
  const commands: unknown[] = [];
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand(input: unknown) {
      commands.push(input);
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "restart-1" },
      body: JSON.stringify({
        operation: "server.restart",
        parameters: {},
      }),
    },
  ));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
    status: "queued",
  });
  assert.deepEqual(commands, [{
    accountId: "psz-account-owner-1",
    communityServerId: serverId,
    idempotencyKey: "restart-1",
    operation: "server.restart",
    parameters: {},
  }]);
});

test("owner command endpoint rejects unsafe parameters and disabled update operations", async () => {
  let calls = 0;
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand() {
      calls += 1;
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const invalidParameters = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "restart-2" },
      body: JSON.stringify({
        operation: "server.restart",
        parameters: { unsupportedOption: true },
      }),
    },
  ));
  const disabledUpdate = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "update-1" },
      body: JSON.stringify({ operation: "server.update" }),
    },
  ));
  assert.equal(invalidParameters.status, 400);
  assert.equal(disabledUpdate.status, 400);
  assert.equal(calls, 0);
});


test("owner command endpoint returns 404 when the server is not owned by the account", async () => {
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand() { throw new Error("COMMUNITY_SERVER_NOT_FOUND"); },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "start-1" },
      body: JSON.stringify({ operation: "server.start" }),
    },
  ));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "COMMUNITY_SERVER_NOT_FOUND" });
});


test("owner can rotate the Agent credential and receives the replacement once", async () => {
  const rotations: unknown[] = [];
  const store = {
    async consumeRateLimit() { return true; },
    createAgentToken() {
      return {
        token: "psza_" + "B".repeat(43),
        digest: "a".repeat(64),
        credentialId: "b6b34e9d-4e65-4f02-bdb5-2e4d2f8f0b1a",
      };
    },
    async rotateOwnerAgentCredential(input: unknown) { rotations.push(input); },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/agent-credential/rotate`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    },
  ));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("pragma"), "no-cache");
  assert.deepEqual(await response.json(), {
    communityServerId: serverId,
    credentialId: "b6b34e9d-4e65-4f02-bdb5-2e4d2f8f0b1a",
    agentCredential: "psza_" + "B".repeat(43),
    protocolVersion: 1,
  });
  assert.deepEqual(rotations, [{
    accountId: "psz-account-owner-1",
    communityServerId: serverId,
    credentialId: "b6b34e9d-4e65-4f02-bdb5-2e4d2f8f0b1a",
    tokenDigest: "a".repeat(64),
  }]);
});

test("owner can revoke the Agent credential and destructive actions require confirmation", async () => {
  let revocations = 0;
  const store = {
    async consumeRateLimit() { return true; },
    async revokeOwnerAgentCredential() { revocations += 1; return true; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const missingConfirmation = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/agent-credential/revoke`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: false }),
    },
  ));
  assert.equal(missingConfirmation.status, 400);
  assert.equal(revocations, 0);
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/agent-credential/revoke`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    },
  ));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { revoked: true });
  assert.equal(revocations, 1);
});


test("owner can list only their Community Servers through the authenticated manager route", async () => {
  const servers = [{
    communityServerId: serverId,
    name: "My VPS",
    serverProcessState: "running",
    heartbeatFresh: true,
  }];
  let listedAccount = "";
  const store = {
    async consumeRateLimit() { return true; },
    async listOwnerServers(accountId: string) {
      listedAccount = accountId;
      return servers;
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request("https://api.example/v1/community-servers/owned"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { servers });
  assert.equal(listedAccount, "psz-account-owner-1");
});

test("owner server list rejects query strings and non-GET methods", async () => {
  const store = {
    async consumeRateLimit() { return true; },
    async listOwnerServers() { return []; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const query = await handler(new Request("https://api.example/v1/community-servers/owned?limit=100"));
  const method = await handler(new Request("https://api.example/v1/community-servers/owned", { method: "POST" }));
  assert.equal(query.status, 400);
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET");
});


test("owner server list allows same-site cookie GET without a CSRF token but rejects cross-site fetches", async () => {
  let csrfChecks = 0;
  const store = {
    async consumeRateLimit() { return true; },
    async listOwnerServers() { return []; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "cookie" as const,
    }),
    verifyCsrf: async () => { csrfChecks += 1; return false; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const sameSite = await handler(new Request("https://api.example/v1/community-servers/owned", {
    headers: { cookie: "__Host-psz_session=present", "sec-fetch-site": "same-origin" },
  }));
  const crossSite = await handler(new Request("https://api.example/v1/community-servers/owned", {
    headers: {
      cookie: "__Host-psz_session=present",
      origin: "https://manager.example",
      "sec-fetch-site": "cross-site",
    },
  }));
  assert.equal(sameSite.status, 200);
  assert.equal(crossSite.status, 403);
  assert.equal(csrfChecks, 0);
});


test("owner can read the status of a command for their own server", async () => {
  const command = {
    commandId: "a2b8c9d0-1111-4111-8111-111111111111",
    operation: "server.restart",
    parameters: { gracefulTimeoutSeconds: 30 },
    status: "running",
    resultCode: null,
    safeMessage: null,
    createdAt: "2026-12-19T12:00:00.000Z",
    expiresAt: "2026-12-19T12:02:00.000Z",
    deliveredAt: "2026-12-19T12:00:01.000Z",
    startedAt: "2026-12-19T12:00:02.000Z",
    completedAt: null,
  };
  let lookup: unknown;
  const store = {
    async consumeRateLimit() { return true; },
    async getOwnerCommand(input: unknown) { lookup = input; return command; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands/${command.commandId}`,
  ));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { command });
  assert.deepEqual(lookup, {
    accountId: "psz-account-owner-1",
    communityServerId: serverId,
    commandId: command.commandId,
  });
});

test("owner command status rejects query strings before rate limiting or store access", async () => {
  let rateLimitCalls = 0;
  let lookupCalls = 0;
  const store = {
    async consumeRateLimit() { rateLimitCalls += 1; return true; },
    async getOwnerCommand() { lookupCalls += 1; return null; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands/a2b8c9d0-1111-4111-8111-111111111111?verbose=true`,
  ));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_QUERY" });
  assert.equal(rateLimitCalls, 0);
  assert.equal(lookupCalls, 0);
});

test("owner command status hides commands belonging to another account", async () => {
  const store = {
    async consumeRateLimit() { return true; },
    async getOwnerCommand() { return null; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-2",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands/a2b8c9d0-1111-4111-8111-111111111111`,
  ));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "COMMAND_NOT_FOUND" });
});

test("owner credential rotation rejects cross-site cookie requests before changing credentials", async () => {
  let rotations = 0;
  let csrfChecks = 0;
  const store = {
    async consumeRateLimit() { return true; },
    createAgentToken() {
      return { token: "psza_" + "C".repeat(43), digest: "c".repeat(64), credentialId: "b6b34e9d-4e65-4f02-bdb5-2e4d2f8f0b1a" };
    },
    async rotateOwnerAgentCredential() { rotations += 1; },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "cookie" as const,
    }),
    verifyCsrf: async () => { csrfChecks += 1; return true; },
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/agent-credential/rotate`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://manager.example",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ confirm: true }),
    },
  ));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "CROSS_SITE_REQUEST_REJECTED" });
  assert.equal(csrfChecks, 0);
  assert.equal(rotations, 0);
});




test("Agent command result rejects client timestamps that the server does not persist", async () => {
  let resultCalls = 0;
  const { handler } = makeHandler({
    async reportCommandResult() {
      resultCalls += 1;
      return "updated";
    },
  });
  const response = await handler(new Request(
    "https://api.example/v1/community-agent/commands/a2b8c9d0-1111-4111-8111-111111111111/result",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        processGeneration: generation,
        state: "succeeded",
        startedAt: "2026-12-19T12:00:00.000Z",
        completedAt: "2026-12-19T12:00:05.000Z",
      }),
    },
  ));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(resultCalls, 0);
});

test("Community Agent heartbeat rejects oversized, malformed, and non-JSON bodies before persistence", async () => {
  const { handler, calls } = makeHandler();
  const endpoint = "https://api.example/v1/community-agent/heartbeat";
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const cases: Request[] = [
    new Request(endpoint, {
      method: "POST",
      headers: { ...headers, "content-length": String(16 * 1024 + 1) },
      body: "{}",
    }),
    new Request(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        agentVersion: "0.1.0",
        processGeneration: generation,
        sequence: 8,
        serverProcessState: "running",
        publicListing: listing,
      }) + " ".repeat(16 * 1024 + 1),
    }),
    new Request(endpoint, {
      method: "POST",
      headers,
      body: "{not-json",
    }),
    new Request(endpoint, {
      method: "POST",
      headers: { authorization: headers.authorization, "content-type": "text/plain" },
      body: "{}",
    }),
  ];

  for (const request of cases) {
    const response = await handler(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }
  assert.equal(calls.length, 0);
});

test("Community Agent heartbeat rejects wrong types for optional fields instead of silently dropping them", async () => {
  const { handler, calls } = makeHandler();
  const base = {
    protocolVersion: 1,
    agentVersion: "0.1.0",
    processGeneration: generation,
    sequence: 8,
    serverProcessState: "running",
    publicListing: listing,
  };
  for (const body of [
    { ...base, playerCount: "4" },
    { ...base, serverBuild: 42 },
    { ...base, currentMap: false },
    { ...base, currentMode: [] },
    { ...base, telemetry: { cpuPercent: "12" } },
    { ...base, telemetry: { memoryBytes: "1024" } },
    { ...base, telemetry: { diskFreeBytes: null } },
  ]) {
    const response = await handler(new Request("https://api.example/v1/community-agent/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }
  assert.equal(calls.length, 0);
});


test("owner command endpoint hides unexpected PostgreSQL errors behind a generic response", async () => {
  const internalDatabaseError =
    'relation "community_server_commands" does not exist; SQLSTATE 42P01 at query SELECT * FROM private_table';
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand() { throw new Error(internalDatabaseError); },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });

  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "start-db-error-1" },
      body: JSON.stringify({ operation: "server.start" }),
    },
  ));

  assert.equal(response.status, 503);
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { error: "COMMUNITY_AGENT_UNAVAILABLE" });
  assert.equal(body.includes(internalDatabaseError), false);
  assert.equal(body.includes("SQLSTATE"), false);
  assert.equal(body.includes("private_table"), false);
});


test("owner command endpoint returns 429 when the account rate limit is exhausted", async () => {
  const rateLimitCalls: unknown[] = [];
  let commandCalls = 0;
  const store = {
    async consumeRateLimit(input: unknown) {
      rateLimitCalls.push(input);
      return false;
    },
    async createOwnerCommand() {
      commandCalls += 1;
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });

  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "start-rate-limit-1" },
      body: JSON.stringify({ operation: "server.start" }),
    },
  ));

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "RATE_LIMITED" });
  assert.deepEqual(rateLimitCalls, [{
    scopeType: "account",
    scopeValue: "psz-account-owner-1",
    action: "owner_command",
    maxRequests: 30,
  }]);
  assert.equal(commandCalls, 0);
});


test("owner command endpoint fails closed when account rate limiting is unavailable", async () => {
  const internalRateLimitError = 'relation "community_rate_limits" does not exist; SQLSTATE 42P01';
  let commandCalls = 0;
  const store = {
    async consumeRateLimit() { throw new Error(internalRateLimitError); },
    async createOwnerCommand() {
      commandCalls += 1;
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });

  const response = await handler(new Request(
    `https://api.example/v1/community-servers/${serverId}/commands`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "start-rate-limit-error-1" },
      body: JSON.stringify({ operation: "server.start" }),
    },
  ));

  assert.equal(response.status, 503);
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { error: "COMMUNITY_AGENT_UNAVAILABLE" });
  assert.equal(body.includes(internalRateLimitError), false);
  assert.equal(body.includes("SQLSTATE"), false);
  assert.equal(commandCalls, 0);
});


test("owner command endpoint returns the existing command for an idempotent retry", async () => {
  const calls: unknown[] = [];
  const commandId = "a2b8c9d0-1111-4111-8111-111111111111";
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand(input: unknown) {
      calls.push(input);
      return calls.length === 1
        ? { commandId, status: "queued" as const }
        : { commandId, status: "existing" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const endpoint = `https://api.example/v1/community-servers/${serverId}/commands`;
  const makeRequest = () => new Request(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "retry-same-command-1" },
    body: JSON.stringify({ operation: "server.restart", parameters: {} }),
  });

  const first = await handler(makeRequest());
  const retry = await handler(makeRequest());

  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { commandId, status: "queued" });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { commandId, status: "existing" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls, [
    {
      accountId: "psz-account-owner-1",
      communityServerId: serverId,
      idempotencyKey: "retry-same-command-1",
      operation: "server.restart",
      parameters: {},
    },
    {
      accountId: "psz-account-owner-1",
      communityServerId: serverId,
      idempotencyKey: "retry-same-command-1",
      operation: "server.restart",
      parameters: {},
    },
  ]);
});


test("owner command endpoint returns 409 when an idempotency key is reused for a different operation", async () => {
  const calls: unknown[] = [];
  const commandId = "a2b8c9d0-1111-4111-8111-111111111111";
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand(input: unknown) {
      calls.push(input);
      return calls.length === 1
        ? { commandId, status: "queued" as const }
        : { commandId, status: "conflict" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const endpoint = `https://api.example/v1/community-servers/${serverId}/commands`;
  const send = (operation: string) => handler(new Request(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "same-key-different-operation" },
    body: JSON.stringify({ operation }),
  }));

  const first = await send("server.start");
  const conflict = await send("server.stop");

  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { commandId, status: "queued" });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "IDEMPOTENCY_CONFLICT" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls, [
    {
      accountId: "psz-account-owner-1",
      communityServerId: serverId,
      idempotencyKey: "same-key-different-operation",
      operation: "server.start",
      parameters: {},
    },
    {
      accountId: "psz-account-owner-1",
      communityServerId: serverId,
      idempotencyKey: "same-key-different-operation",
      operation: "server.stop",
      parameters: {},
    },
  ]);
});


test("owner command endpoint validates idempotency key presence, characters, and length", async () => {
  let rateLimitCalls = 0;
  let commandCalls = 0;
  const store = {
    async consumeRateLimit() { rateLimitCalls += 1; return true; },
    async createOwnerCommand() {
      commandCalls += 1;
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const endpoint = `https://api.example/v1/community-servers/${serverId}/commands`;
  const send = (key?: string) => handler(new Request(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
    body: JSON.stringify({ operation: "server.start" }),
  }));

  const missing = await send();
  const malformed = await send("contains spaces");
  const minimumLength = await send("a");
  const maximumLength = await send("k".repeat(128));
  const tooLong = await send("k".repeat(129));

  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "IDEMPOTENCY_KEY_REQUIRED" });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "IDEMPOTENCY_KEY_REQUIRED" });
  assert.equal(minimumLength.status, 202);
  assert.equal(maximumLength.status, 202);
  assert.equal(tooLong.status, 400);
  assert.deepEqual(await tooLong.json(), { error: "IDEMPOTENCY_KEY_REQUIRED" });
  assert.equal(rateLimitCalls, 5);
  assert.equal(commandCalls, 2);
});


test("owner command endpoint rejects malformed, non-JSON, and oversized bodies before persistence", async () => {
  let commandCalls = 0;
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand() {
      commandCalls += 1;
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const endpoint = `https://api.example/v1/community-servers/${serverId}/commands`;
  const cases = [
    new Request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "bad-json-1" },
      body: "{",
    }),
    new Request(endpoint, {
      method: "POST",
      headers: { "content-type": "text/plain", "idempotency-key": "wrong-type-1" },
      body: "{}",
    }),
    new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "oversized-1",
        "content-length": String(16 * 1024 + 1),
      },
      body: JSON.stringify({ operation: "server.start" }),
    }),
  ];

  for (const request of cases) {
    const response = await handler(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }
  assert.equal(commandCalls, 0);
});

test("owner command endpoint rejects bodies over the byte limit without Content-Length", async () => {
  let commandCalls = 0;
  const store = {
    async consumeRateLimit() { return true; },
    async createOwnerCommand() {
      commandCalls += 1;
      return { commandId: "a2b8c9d0-1111-4111-8111-111111111111", status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const endpoint = `https://api.example/v1/community-servers/${serverId}/commands`;
  const body = JSON.stringify({ operation: "server.start" }) + " ".repeat(16 * 1024);
  const request = new Request(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "streamed-oversized-1",
    },
    body,
  });

  assert.equal(request.headers.has("content-length"), false);
  const response = await handler(request);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(commandCalls, 0);
});

test("Community Agent poll, ACK, and result reject oversized streamed JSON before persistence", async () => {
  const calls = { poll: 0, ack: 0, result: 0 };
  const { handler } = makeHandler({
    async pollCommand() {
      calls.poll += 1;
      return null;
    },
    async acknowledgeCommand() {
      calls.ack += 1;
      return "updated";
    },
    async reportCommandResult() {
      calls.result += 1;
      return "updated";
    },
  });
  const commandId = "a2b8c9d0-1111-4111-8111-111111111111";
  const cases = [
    {
      path: "/v1/community-agent/commands/poll",
      body: { protocolVersion: 1, processGeneration: generation },
    },
    {
      path: `/v1/community-agent/commands/${commandId}/ack`,
      body: { processGeneration: generation, state: "accepted" },
    },
    {
      path: `/v1/community-agent/commands/${commandId}/result`,
      body: { processGeneration: generation, state: "running" },
    },
  ];
  for (const item of cases) {
    const request = new Request(`https://api.example${item.path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(item.body) + " ".repeat(16 * 1024 + 1),
    });
    assert.equal(request.headers.has("content-length"), false);
    const response = await handler(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  }
  assert.deepEqual(calls, { poll: 0, ack: 0, result: 0 });
});

test("Community Agent enrollment rejects oversized streamed JSON before creating credentials", async () => {
  let tokenCalls = 0;
  let redeemCalls = 0;
  const { handler } = makeHandler({
    createAgentToken() {
      tokenCalls += 1;
      return { credentialId, token: "unused", digest: "unused" };
    },
    async redeemPairingChallenge() {
      redeemCalls += 1;
      return null;
    },
  });
  const response = await handler(new Request("https://api.example/v1/community-agent/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ protocolVersion: "1", pairingCode: "ABC123" }) + " ".repeat(16 * 1024 + 1),
  }));
  assert.equal(response.headers.has("content-length"), false);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(tokenCalls, 0);
  assert.equal(redeemCalls, 0);
});

test("pairing challenge creation rejects oversized streamed JSON before creating a challenge", async () => {
  let codeCalls = 0;
  let insertCalls = 0;
  let rateLimitCalls = 0;
  const store = {
    async consumeRateLimit() {
      rateLimitCalls += 1;
      return true;
    },
    createPairingCode() {
      codeCalls += 1;
      return { challengeId: "a2b8c9d0-1111-4111-8111-111111111111", code: "ABC123", digest: "unused", expiresAt: "2026-12-20T17:00:00.000Z" };
    },
    async insertPairingChallenge() {
      insertCalls += 1;
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const response = await handler(new Request("https://api.example/v1/community-agent/pairing-challenges", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ serverLabel: "Test server" }) + " ".repeat(16 * 1024 + 1),
  }));
  assert.equal(response.headers.has("content-length"), false);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.equal(codeCalls, 0);
  assert.equal(insertCalls, 0);
  assert.equal(rateLimitCalls, 0);
});

test("owner credential revoke and rotate reject oversized streamed JSON before credential changes", async () => {
  const calls = { revoke: 0, rotate: 0, createToken: 0 };
  const store = {
    async consumeRateLimit() { return true; },
    async revokeOwnerAgentCredential() {
      calls.revoke += 1;
      return true;
    },
    createAgentToken() {
      calls.createToken += 1;
      return { credentialId, token: "unused", digest: "unused" };
    },
    async rotateOwnerAgentCredential() {
      calls.rotate += 1;
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => ({
      accountId: "psz-account-owner-1",
      sessionBindingSecret: "s".repeat(64),
      transport: "bearer" as const,
    }),
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  for (const action of ["revoke", "rotate"] as const) {
    const response = await handler(new Request(
      `https://api.example/v1/community-servers/${serverId}/agent-credential/${action}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }) + " ".repeat(16 * 1024 + 1),
      },
    ));
    assert.equal(response.headers.has("content-length"), false);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "CONFIRMATION_REQUIRED" });
  }
  assert.deepEqual(calls, { revoke: 0, rotate: 0, createToken: 0 });
});

test("Community Agent routes reject unsupported methods before authentication or store access", async () => {
  const calls = { authenticate: 0, rateLimit: 0, agentAuth: 0 };
  const store = {
    async consumeRateLimit() {
      calls.rateLimit += 1;
      return true;
    },
    async authenticateAgent() {
      calls.agentAuth += 1;
      return { communityServerId: serverId, credentialId };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => {
      calls.authenticate += 1;
      return {
        accountId: "psz-account-owner-1",
        sessionBindingSecret: "s".repeat(64),
        transport: "bearer" as const,
      };
    },
    verifyCsrf: async () => false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => "test-client",
  });
  const routes = [
    { path: "/v1/community-servers/owned", allowed: "GET" },
    { path: `/v1/community-servers/${serverId}/commands/a2b8c9d0-1111-4111-8111-111111111111`, allowed: "GET" },
    { path: "/v1/community-agent/pairing-challenges", allowed: "POST" },
    { path: "/v1/community-agent/enroll", allowed: "POST" },
    { path: "/v1/community-agent/heartbeat", allowed: "POST" },
    { path: "/v1/community-agent/commands/poll", allowed: "POST" },
    { path: "/v1/community-agent/commands/a2b8c9d0-1111-4111-8111-111111111111/ack", allowed: "POST" },
    { path: "/v1/community-agent/commands/a2b8c9d0-1111-4111-8111-111111111111/result", allowed: "POST" },
    { path: `/v1/community-servers/${serverId}/commands`, allowed: "POST" },
    { path: `/v1/community-servers/${serverId}/agent-credential/revoke`, allowed: "POST" },
    { path: `/v1/community-servers/${serverId}/agent-credential/rotate`, allowed: "POST" },
  ];
  for (const route of routes) {
    const method = route.allowed === "GET" ? "POST" : "GET";
    const response = await handler(new Request(`https://api.example${route.path}`, { method }));
    assert.equal(response.status, 405, `${method} ${route.path}`);
    assert.equal(response.headers.get("allow"), route.allowed);
  }
  assert.deepEqual(calls, { authenticate: 0, rateLimit: 0, agentAuth: 0 });
});

test("Community Agent command routes reject malformed paths and UUIDs before rate limiting or persistence", async () => {
  let authenticationCalls = 0;
  const rateLimitActions: string[] = [];
  let ackCalls = 0;
  const { handler } = makeHandler({
    async authenticateAgent() {
      authenticationCalls += 1;
      return { communityServerId: serverId, credentialId };
    },
    async consumeRateLimit(input: { action: string }) {
      rateLimitActions.push(input.action);
      return true;
    },
    async acknowledgeCommand() {
      ackCalls += 1;
      return "accepted";
    },
  });
  const malformedPath = await handler(new Request(
    "https://api.example/v1/community-agent/commands/not-a-uuid/ack",
    { method: "POST" },
  ));
  assert.equal(malformedPath.status, 404);
  assert.equal(authenticationCalls, 0);

  const malformedUuid = "a".repeat(36);
  const invalidCommandId = await handler(new Request(
    `https://api.example/v1/community-agent/commands/${malformedUuid}/ack`,
    { method: "POST", headers: { authorization: `Bearer ${token}` } },
  ));
  assert.equal(invalidCommandId.status, 400);
  assert.deepEqual(await invalidCommandId.json(), { error: "INVALID_COMMAND_ID" });
  assert.equal(authenticationCalls, 1);
  assert.deepEqual(rateLimitActions, ["agent_auth"]);
  assert.equal(ackCalls, 0);
});


test("Community Agent Authorization rejects HTAB instead of the required SP separator", async () => {
  let authenticationCalls = 0;
  const { handler } = makeHandler({
    async authenticateAgent() {
      authenticationCalls += 1;
      return { communityServerId: serverId, credentialId };
    },
  });
  const requestWithTab = request(listing);
  const headers = new Headers(requestWithTab.headers);
  headers.set("authorization", `Bearer\t${token}`);
  const response = await handler(new Request(requestWithTab, { headers }));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "AGENT_AUTH_REQUIRED" });
  assert.equal(authenticationCalls, 0);
});

test("Community Agent Authorization scheme is case-insensitive and accepts multiple SP separators", async () => {
  for (const authorization of [`bEaReR ${token}`, `Bearer   ${token}`]) {
    const { handler, calls } = makeHandler();
    const requestWithScheme = request(listing);
    const headers = new Headers(requestWithScheme.headers);
    headers.set("authorization", authorization);
    const response = await handler(new Request(requestWithScheme, { headers }));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      accepted: true,
      serverTime: "2026-12-19T12:00:00.000Z",
      nextHeartbeatSeconds: 15,
      commandPollAfterSeconds: 0,
    });
    assert.equal(calls.length, 1);
  }
});
