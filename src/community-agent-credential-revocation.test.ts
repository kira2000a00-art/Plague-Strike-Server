import assert from "node:assert/strict";
import test from "node:test";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";

const serverId = "10000000-0000-4000-8000-000000000001";

function setup(options: {
  authenticated?: boolean;
  csrfValid?: boolean;
  revokeStatus?: "revoked" | "already_revoked" | "not_found";
  rateAllowed?: boolean;
} = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const store = {
    async consumeRateLimit(input: unknown) {
      calls.push({ method: "consumeRateLimit", args: [input] });
      return options.rateAllowed ?? true;
    },
    async revokeAgentCredential(input: unknown) {
      calls.push({ method: "revokeAgentCredential", args: [input] });
      return options.revokeStatus ?? "revoked";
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
  function request(body: unknown = {}) {
    return new Request(
      `https://api.example/v1/community-agent/servers/${serverId}/credentials/revoke`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer pszs_test" },
        body: JSON.stringify(body),
      },
    );
  }
  return { handler, request, calls };
}

test("owner can revoke the Agent credential and repeated revocation is idempotent", async () => {
  const first = setup();
  const response = await first.handler(first.request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "revoked" });
  assert.deepEqual(first.calls.find(x => x.method === "revokeAgentCredential")?.args[0], {
    accountId: "psz-account-1",
    communityServerId: serverId,
  });
  assert.equal(first.calls.filter(x => x.method === "consumeRateLimit").length, 2);

  const repeated = setup({ revokeStatus: "already_revoked" });
  const duplicate = await repeated.handler(repeated.request());
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { status: "already_revoked" });
});

test("credential revocation requires an authenticated owner and exact empty JSON body", async () => {
  const unauthenticated = setup({ authenticated: false });
  const denied = await unauthenticated.handler(unauthenticated.request());
  assert.equal(denied.status, 401);
  assert.equal(unauthenticated.calls.length, 0);

  const invalid = setup();
  const badBody = await invalid.handler(invalid.request({ force: true }));
  assert.equal(badBody.status, 400);
  assert.equal(invalid.calls.length, 0);
});

test("credential revocation hides unowned servers and applies dedicated rate limits", async () => {
  const missing = setup({ revokeStatus: "not_found" });
  const notFound = await missing.handler(missing.request());
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: "COMMUNITY_SERVER_NOT_FOUND" });

  const limited = setup({ rateAllowed: false });
  const rateLimited = await limited.handler(limited.request());
  assert.equal(rateLimited.status, 429);
  assert.deepEqual(await rateLimited.json(), { error: "RATE_LIMITED" });
  assert.equal(limited.calls.some(x => x.method === "revokeAgentCredential"), false);
});
