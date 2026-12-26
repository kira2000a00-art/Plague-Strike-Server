import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const pairingCode = "pszp_" + "a".repeat(43);
const token = "psza_" + "b".repeat(43);

function setup(options: {
  authenticated?: boolean;
  insertAllowed?: boolean;
} = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const store = {
    async consumeRateLimit(input: unknown) {
      calls.push({ method: "consumeRateLimit", args: [input] });
      return true;
    },
    createPairingCode() {
      return {
        code: pairingCode,
        digest: "a".repeat(64),
        challengeId: "30000000-0000-4000-8000-000000000003",
        expiresAt: "2026-12-26T22:00:00.000Z",
      };
    },
    async insertPairingChallenge(input: unknown) {
      calls.push({ method: "insertPairingChallenge", args: [input] });
      return options.insertAllowed ?? true;
    },
    createAgentToken() {
      return { token, digest: "b".repeat(64), credentialId };
    },
    async redeemPairingChallenge(input: unknown) {
      calls.push({ method: "redeemPairingChallenge", args: [input] });
      return { communityServerId: serverId, credentialId, ownerAccountId: "psz-account-1" };
    },
  } as unknown as PostgresCommunityAgentStore;
  const handler = createCommunityAgentHttpHandler({
    store,
    authenticate: async () => options.authenticated === false ? null : {
      accountId: "psz-account-1",
      sessionBindingSecret: "s".repeat(32),
      transport: "bearer" as const,
    },
    verifyCsrf: async () => true,
    allowedOrigins: ["https://game.example"],
    getTrustedClientKey: () => "trusted-test-client",
  });
  return { handler, calls };
}

test("owner can create a pairing challenge targeting an existing server for credential rotation", async () => {
  const { handler, calls } = setup();
  const response = await handler(new Request("https://api.example/v1/community-agent/pairing-challenges", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer pszs_test" },
    body: JSON.stringify({ serverLabel: "Existing server", communityServerId: serverId }),
  }));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    challengeId: "30000000-0000-4000-8000-000000000003",
    pairingCode,
    expiresAt: "2026-12-26T22:00:00.000Z",
    purpose: "credential_rotation",
  });
  assert.deepEqual(calls.find(x => x.method === "insertPairingChallenge")?.args[0], {
    challengeId: "30000000-0000-4000-8000-000000000003",
    codeDigest: "a".repeat(64),
    accountId: "psz-account-1",
    serverLabel: "Existing server",
    expiresAt: "2026-12-26T22:00:00.000Z",
    targetCommunityServerId: serverId,
  });
});

test("rotation pairing creation hides unowned servers and requires an owner session", async () => {
  const unowned = setup({ insertAllowed: false });
  const missing = await unowned.handler(new Request("https://api.example/v1/community-agent/pairing-challenges", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer pszs_test" },
    body: JSON.stringify({ serverLabel: "Other server", communityServerId: serverId }),
  }));
  assert.equal(missing.status, 404);

  const unauthenticated = setup({ authenticated: false });
  const denied = await unauthenticated.handler(new Request("https://api.example/v1/community-agent/pairing-challenges", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ serverLabel: "Existing server", communityServerId: serverId }),
  }));
  assert.equal(denied.status, 401);
  assert.equal(unauthenticated.calls.length, 0);
});

test("rotation pairing redemption returns the replacement token for the existing server identity", async () => {
  const { handler, calls } = setup();
  const response = await handler(new Request("https://api.example/v1/community-agent/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ protocolVersion: "1", pairingCode }),
  }));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    communityServerId: serverId,
    credentialId,
    agentCredential: token,
    protocolVersion: 1,
  });
  assert.deepEqual(calls.find(x => x.method === "redeemPairingChallenge")?.args[0], {
    codeDigest: createHash("sha256").update(pairingCode, "utf8").digest("hex"),
    communityServerId: assert.match(
      String((calls.find(x => x.method === "redeemPairingChallenge")?.args[0] as { communityServerId: string }).communityServerId),
      /^[0-9a-f-]{36}$/i,
    ) && (calls.find(x => x.method === "redeemPairingChallenge")?.args[0] as { communityServerId: string }).communityServerId,
    credentialId,
    tokenDigest: "b".repeat(64),
  });
});
