import assert from "node:assert/strict";
import test from "node:test";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const commandId = "20000000-0000-4000-8000-000000000002";

function setup(options: {
  authenticated?: boolean;
  csrfValid?: boolean;
  commandResult?: { commandId: string; status: "queued" | "existing" | "conflict" };
  rateAllowed?: boolean;
} = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const store = {
    async consumeRateLimit(input: unknown) {
      calls.push({ method: "consumeRateLimit", args: [input] });
      return options.rateAllowed ?? true;
    },
    async createOwnerCommand(input: unknown) {
      calls.push({ method: "createOwnerCommand", args: [input] });
      return options.commandResult ?? { commandId, status: "queued" as const };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => options.authenticated === false ? null : {
      accountId: "psz-account-1",
      sessionBindingSecret: "s".repeat(32),
      transport: "bearer" as const,
    },
    verifyCsrf: async () => options.csrfValid ?? true,
    allowedOrigins: ["https://game.example"],
    getTrustedClientKey: () => "trusted-test-client",
  });
  function request(body: unknown) {
    return new Request(`https://api.example/v1/community-agent/servers/${serverId}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer pszs_test" },
      body: JSON.stringify(body),
    });
  }
  return { handler, request, calls };
}

test("owner can enqueue an idempotent lifecycle command", async () => {
  const { handler, request, calls } = setup();
  const response = await handler(request({
    idempotencyKey: "mobile-start-001",
    operation: "server.start",
  }));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { commandId, status: "queued" });
  const create = calls.find(call => call.method === "createOwnerCommand");
  assert.deepEqual(create?.args[0], {
    accountId: "psz-account-1",
    communityServerId: serverId,
    idempotencyKey: "mobile-start-001",
    operation: "server.start",
    parameters: {},
  });
  assert.equal(calls.filter(call => call.method === "consumeRateLimit").length, 2);
});

test("owner command endpoint requires an authenticated session", async () => {
  const { handler, request } = setup({ authenticated: false });
  const response = await handler(request({
    idempotencyKey: "mobile-start-002",
    operation: "server.start",
  }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });
});

test("owner command endpoint rejects non-empty parameters and disabled updates", async () => {
  const first = setup();
  const invalid = await first.handler(first.request({
    idempotencyKey: "mobile-start-003",
    operation: "server.start",
    parameters: { executable: "/bin/sh" },
  }));
  assert.equal(invalid.status, 400);

  const second = setup();
  const update = await second.handler(second.request({
    idempotencyKey: "mobile-update-001",
    operation: "server.update",
  }));
  assert.equal(update.status, 409);
  assert.deepEqual(await update.json(), { error: "OPERATION_NOT_AVAILABLE" });
});

test("owner command endpoint returns idempotency conflicts and rate limits abuse", async () => {
  const conflictSetup = setup({ commandResult: { commandId, status: "conflict" } });
  const conflict = await conflictSetup.handler(conflictSetup.request({
    idempotencyKey: "same-key",
    operation: "server.start",
  }));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "IDEMPOTENCY_CONFLICT" });

  const limitedSetup = setup({ rateAllowed: false });
  const limited = await limitedSetup.handler(limitedSetup.request({
    idempotencyKey: "limited-key",
    operation: "server.stop",
  }));
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "RATE_LIMITED" });
});
