import assert from "node:assert/strict";
import test from "node:test";
import { createCommunityServerOwnerHttpHandler } from "./community-server-owner-http-handler.js";

const session = { accountId: "owner-1", sessionBindingSecret: "s".repeat(64), transport: "cookie" as const };
const serverId = "123e4567-e89b-42d3-a456-426614174000";

function makeHandler(options: {
  authenticated?: boolean;
  csrfValid?: boolean;
  accountAllowed?: boolean;
  clientAllowed?: boolean;
  commandResult?: { commandId: string; status: "queued" | "existing" | "conflict" };
  commandError?: string;
  trustedClientKey?: string;
} = {}) {
  const calls: Array<{ method: string; input?: unknown }> = [];
  const store = {
    consumeRateLimit: async (input: unknown) => {
      calls.push({ method: "rate", input });
      const scope = (input as { scopeType: string }).scopeType;
      return scope === "account" ? options.accountAllowed !== false : options.clientAllowed !== false;
    },
    listOwnedServers: async (accountId: string, limit: number) => {
      calls.push({ method: "list", input: { accountId, limit } });
      return [{ communityServerId: serverId, displayName: "Test VPS" }];
    },
    getOwnedServer: async (accountId: string, communityServerId: string) => {
      calls.push({ method: "detail", input: { accountId, communityServerId } });
      return { communityServerId, displayName: "Test VPS", credentialStatus: "active" };
    },
    revokeOwnedAgentCredential: async (input: unknown) => {
      calls.push({ method: "revoke", input });
      return { status: "revoked" as const, cancelledCommands: 2 };
    },
    rotateOwnedAgentCredential: async (input: unknown) => {
      calls.push({ method: "rotate", input });
      return { status: "rotated" as const, credentialId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", cancelledCommands: 1 };
    },
    createOwnerCommand: async (input: unknown) => {
      calls.push({ method: "command", input });
      if (options.commandError) throw new Error(options.commandError);
      if (options.commandResult) return options.commandResult;
      return { commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "queued" as const };
    },
  };
  const handler = createCommunityServerOwnerHttpHandler({
    store: store as never,
    authenticate: async () => options.authenticated === false ? null : session,
    verifyCsrf: async () => options.csrfValid !== false,
    allowedOrigins: ["https://manager.example"],
    getTrustedClientKey: () => options.trustedClientKey ?? "trusted-client-1",
  });
  return { handler, calls };
}

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://api.example/v1/community-servers/${serverId}/commands`, {
    method: "POST",
    headers: {
      origin: "https://manager.example",
      cookie: "__Host-psz_session=pszs_${"a".repeat(43)}",
      "content-type": "application/json",
      "idempotency-key": "command-001",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("queues an owner command with validated parameters and idempotency", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(request({ operation: "server.restart", parameters: { gracefulTimeoutSeconds: 30 } }));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    status: "queued",
  });
  const command = calls.find(call => call.method === "command")?.input as Record<string, unknown>;
  assert.equal(command.accountId, "owner-1");
  assert.equal(command.communityServerId, serverId);
  assert.equal(command.idempotencyKey, "command-001");
  assert.deepEqual(command.parameters, { gracefulTimeoutSeconds: 30 });
});

test("returns existing idempotent commands without creating a second command", async () => {
  const { handler } = makeHandler({ commandResult: { commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", status: "existing" } });
  const response = await handler(request({ operation: "server.start" }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "existing");
});

test("rejects invalid operation parameters and reserved update operation", async () => {
  const { handler, calls } = makeHandler();
  assert.equal((await handler(request({ operation: "server.stop", parameters: { shell: "reboot" } }))).status, 400);
  assert.equal((await handler(request({ operation: "server.restart", parameters: { gracefulTimeoutSeconds: 121 } }))).status, 400);
  assert.equal((await handler(request({ operation: "server.update" }))).status, 400);
  assert.equal(calls.some(call => call.method === "command"), false);
});

test("requires an authenticated owner and valid cookie CSRF proof", async () => {
  const unauthenticated = makeHandler({ authenticated: false });
  assert.equal((await unauthenticated.handler(request({ operation: "server.start" }))).status, 401);
  const csrfRejected = makeHandler({ csrfValid: false });
  assert.equal((await csrfRejected.handler(request({ operation: "server.start" }))).status, 403);
});

test("enforces account and trusted-client rate limits before inserting commands", async () => {
  const limited = makeHandler({ accountAllowed: false });
  assert.equal((await limited.handler(request({ operation: "server.start" }))).status, 429);
  assert.equal(limited.calls.some(call => call.method === "command"), false);
  const clientLimited = makeHandler({ clientAllowed: false });
  assert.equal((await clientLimited.handler(request({ operation: "server.start" }))).status, 429);
  assert.equal(clientLimited.calls.some(call => call.method === "command"), false);
});

test("maps ownership failure and idempotency conflicts to stable HTTP errors", async () => {
  const ownership = makeHandler({ commandError: "COMMUNITY_SERVER_NOT_FOUND" });
  assert.equal((await ownership.handler(request({ operation: "server.start" }))).status, 404);
  const conflict = makeHandler({ commandResult: { commandId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", status: "conflict" } });
  assert.equal((await conflict.handler(request({ operation: "server.start" }))).status, 409);
});


test("lists only servers returned for the authenticated owner with bounded limit", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(new Request("https://api.example/v1/community-servers?limit=25", {
    method: "GET", headers: { origin: "https://manager.example", cookie: "session=present" },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0], { method: "list", input: { accountId: "owner-1", limit: 25 } });
});

test("returns only the authenticated owner's server detail", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(new Request(`https://api.example/v1/community-servers/${serverId}`, {
    method: "GET", headers: { origin: "https://manager.example", cookie: "session=present" },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0], { method: "detail", input: { accountId: "owner-1", communityServerId: serverId } });
});

test("rejects invalid list limits", async () => {
  const { handler } = makeHandler();
  const response = await handler(new Request("https://api.example/v1/community-servers?limit=1000", {
    method: "GET", headers: { origin: "https://manager.example", cookie: "session=present" },
  }));
  assert.equal(response.status, 400);
});


test("revokes the credential through owner-scoped endpoint with explicit confirmation", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(new Request(`https://api.example/v1/community-servers/${serverId}/agent-credential/revoke`, {
    method: "POST",
    headers: {
      origin: "https://manager.example", cookie: "session=present",
      "content-type": "application/json",
    },
    body: JSON.stringify({ confirm: true }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls.find(call => call.method === "revoke")?.input, {
    accountId: "owner-1", communityServerId: serverId,
  });
  assert.equal((await response.json()).cancelledCommands, 2);
});

test("rotates credentials with caller-generated token and idempotency key", async () => {
  const { handler, calls } = makeHandler();
  const token = "psza_" + "a".repeat(43);
  const response = await handler(new Request(`https://api.example/v1/community-servers/${serverId}/agent-credential/rotate`, {
    method: "POST",
    headers: {
      origin: "https://manager.example", cookie: "session=present",
      "content-type": "application/json", "idempotency-key": "rotate-001",
    },
    body: JSON.stringify({ confirm: true, agentCredential: token }),
  }));
  assert.equal(response.status, 201);
  assert.deepEqual(calls.find(call => call.method === "rotate")?.input, {
    accountId: "owner-1", communityServerId: serverId,
    idempotencyKey: "rotate-001", agentCredential: token,
  });
});

test("rejects malformed rotation token and missing idempotency key", async () => {
  const { handler, calls } = makeHandler();
  const base = `https://api.example/v1/community-servers/${serverId}/agent-credential/rotate`;
  const headers = { origin: "https://manager.example", cookie: "session=present", "content-type": "application/json" };
  assert.equal((await handler(new Request(base, { method: "POST", headers, body: JSON.stringify({ confirm: true, agentCredential: "bad" }) }))).status, 400);
  assert.equal((await handler(new Request(base, { method: "POST", headers: { ...headers, "idempotency-key": "rotate-002" }, body: JSON.stringify({ confirm: true, agentCredential: "bad" }) }))).status, 400);
  assert.equal(calls.some(call => call.method === "rotate"), false);
});


test("keeps account-scoped owner throttling when no trusted client key is supplied", async () => {
  const { handler, calls } = makeHandler({ trustedClientKey: "" });
  const response = await handler(request({ operation: "server.start" }));
  assert.equal(response.status, 202);
  const clientLimit = calls.filter(call => call.method === "rate")[1]?.input as { scopeValue: string };
  assert.equal(clientLimit.scopeValue, "account-fallback:owner-1");
});
