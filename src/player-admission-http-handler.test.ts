import assert from "node:assert/strict";
import test from "node:test";
import { createPlayerAdmissionHttpHandler } from "./player-admission-http-handler.js";

const session = {
  accountId: "psz-account-1",
  sessionBindingSecret: "a".repeat(64),
  transport: "cookie" as const,
};
const allocation = {
  allocationRequestId: "allocation-request-1",
  matchId: "match-1",
  serverInstanceId: "10000000-0000-4000-8000-000000000001",
  serverProcessGeneration: 1,
  buildId: "psz-build-42",
};

function makeHandler(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const handler = createPlayerAdmissionHttpHandler({
    authenticate: async () => session,
    verifyCsrf: async () => true,
    rateLimit: { consume: async () => true },
    allowedOrigins: ["https://game.example"],
    identities: {
      findIdentityForAccount: async (accountId: string, provider: string) => {
        calls.push("identity:" + accountId + ":" + provider);
        return provider === "steam"
          ? { provider: "steam" as const, providerSubject: "76561198000000001" }
          : null;
      },
    },
    allocations: {
      findActiveAllocationWithBuild: async (accountId: string) => {
        calls.push("allocation:" + accountId);
        return allocation;
      },
    },
    issuer: {
      issue: async (identity: unknown, trustedAllocation: unknown) => {
        calls.push("issue:" + JSON.stringify(identity) + ":" + JSON.stringify(trustedAllocation));
        return {
          status: "issued" as const,
          reservationId: "reservation-1",
          token: "signed-grant",
          expiresAtSeconds: 1_900_000_090,
        };
      },
    },
    protocolVersion: 1,
    ...overrides,
  } as Parameters<typeof createPlayerAdmissionHttpHandler>[0]);
  return { handler, calls };
}

function request(body = { buildId: allocation.buildId, protocolVersion: 1 }, headers: Record<string, string> = {}) {
  return new Request("https://api.example/v1/admission/grant", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://game.example",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("issues a grant using only the authenticated PSZ account and preferred linked Steam identity/allocation", async () => {
  const { handler, calls } = makeHandler();
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reservationId: "reservation-1",
    token: "signed-grant",
    expiresAtSeconds: 1_900_000_090,
  });
  assert.ok(calls.includes("identity:psz-account-1:steam"));
  assert.ok(calls.includes("allocation:psz-account-1"));
  assert.ok(calls.some(call => call.startsWith("issue:" + JSON.stringify({ accountId: "psz-account-1", provider: "steam", providerSubject: "76561198000000001" }) + ":")));
  assert.ok(calls.some(call => call.includes('"allocationRequestId":"allocation-request-1"')));
  assert.equal(calls.some(call => call.includes(":apple")), false);
});

test("does not consult legacy Steam identities when Steamworks is disabled", async () => {
  const { handler, calls } = makeHandler({
    identityProviders: ["apple", "google", "eos"],
    identities: {
      findIdentityForAccount: async (accountId: string, provider: string) => {
        calls.push("identity:" + accountId + ":" + provider);
        if (provider === "steam") return { provider: "steam" as const, providerSubject: "76561198000000001" };
        if (provider === "apple") return { provider: "apple" as const, providerSubject: "apple-subject-123" };
        return null;
      },
    },
  });
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(calls.some(call => call.endsWith(":steam")), false);
  assert.ok(calls.includes("identity:psz-account-1:apple"));
  assert.ok(calls.some(call => call.startsWith("issue:" + JSON.stringify({
    accountId: "psz-account-1", provider: "apple", providerSubject: "apple-subject-123",
  }) + ":")));
});

test("issues admission to an Apple-only account without requiring a SteamID", async () => {
  const { handler, calls } = makeHandler({
    identities: {
      findIdentityForAccount: async (accountId: string, provider: string) => {
        calls.push("identity:" + accountId + ":" + provider);
        return provider === "apple"
          ? { provider: "apple" as const, providerSubject: "apple-subject-123" }
          : null;
      },
    },
  });
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.ok(calls.includes("identity:psz-account-1:steam"));
  assert.ok(calls.includes("identity:psz-account-1:apple"));
  assert.ok(calls.some(call => call.startsWith("issue:" + JSON.stringify({ accountId: "psz-account-1", provider: "apple", providerSubject: "apple-subject-123" }) + ":")));
  assert.equal(calls.some(call => call.includes(":google")), false);
});

test("issues admission to a Google-only account after Steam and Apple lookups fail", async () => {
  const { handler, calls } = makeHandler({
    identities: {
      findIdentityForAccount: async (accountId: string, provider: string) => {
        calls.push("identity:" + accountId + ":" + provider);
        return provider === "google"
          ? { provider: "google" as const, providerSubject: "google-subject-456" }
          : null;
      },
    },
  });
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.ok(calls.includes("identity:psz-account-1:google"));
  assert.ok(calls.some(call => call.startsWith("issue:" + JSON.stringify({ accountId: "psz-account-1", provider: "google", providerSubject: "google-subject-456" }) + ":")));
});

test("rejects unauthenticated requests before reading identity or allocation", async () => {
  const { handler, calls } = makeHandler({ authenticate: async () => null });
  const response = await handler(request());
  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
});

test("cookie sessions require an allowed Origin and valid CSRF proof", async () => {
  const { handler } = makeHandler();
  const noOrigin = new Request("https://api.example/v1/admission/grant", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ buildId: allocation.buildId, protocolVersion: 1 }),
  });
  assert.equal((await handler(noOrigin)).status, 403);
  const { handler: csrfHandler } = makeHandler({ verifyCsrf: async () => false });
  assert.equal((await csrfHandler(request())).status, 403);
});

test("native Bearer sessions reject browser Origin and accept origin-free requests", async () => {
  const bearer = { ...session, transport: "bearer" as const };
  const { handler } = makeHandler({ authenticate: async () => bearer });
  assert.equal((await handler(request())).status, 403);
  const nativeRequest = new Request("https://api.example/v1/admission/grant", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer pszs_" + "A".repeat(43),
    },
    body: JSON.stringify({ buildId: allocation.buildId, protocolVersion: 1 }),
  });
  assert.equal((await handler(nativeRequest)).status, 200);
});

test("rejects client-supplied authority fields and malformed bodies", async () => {
  const { handler } = makeHandler();
  const response = await handler(request({
    buildId: allocation.buildId,
    protocolVersion: 1,
    accountId: "attacker-account",
  } as never));
  assert.equal(response.status, 400);
});

test("rejects build and protocol mismatches before signing", async () => {
  const { handler: buildHandler, calls: buildCalls } = makeHandler();
  assert.equal((await buildHandler(request({ buildId: "different-build", protocolVersion: 1 }))).status, 409);
  assert.equal(buildCalls.some(call => call.startsWith("issue:")), false);

  const { handler: protocolHandler, calls: protocolCalls } = makeHandler();
  assert.equal((await protocolHandler(request({ buildId: allocation.buildId, protocolVersion: 2 }))).status, 409);
  assert.equal(protocolCalls.some(call => call.startsWith("issue:")), false);
});

test("fails closed when no linked admission identity or active allocation exists", async () => {
  const { handler: identityHandler } = makeHandler({
    identities: { findIdentityForAccount: async () => null },
  });
  const identityResponse = await identityHandler(request());
  assert.equal(identityResponse.status, 409);
  assert.deepEqual(await identityResponse.json(), { error: "PLATFORM_IDENTITY_REQUIRED" });

  const { handler: allocationHandler } = makeHandler({
    allocations: { findActiveAllocationWithBuild: async () => null },
  });
  assert.equal((await allocationHandler(request())).status, 409);
});

test("signer/store failures do not return a grant", async () => {
  const { handler } = makeHandler({
    issuer: { issue: async () => { throw new Error("signer unavailable"); } },
  });
  assert.equal((await handler(request())).status, 503);
});
