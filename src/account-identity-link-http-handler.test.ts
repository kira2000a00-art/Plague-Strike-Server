import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  AccountLinkProofError,
  createAccountIdentityLinkingService,
  type AccountIdentityLinkStore,
} from "./account-identity-linking.js";
import {
  createAccountIdentityLinkHttpHandler,
  type AuthenticatedAccountLinkSession,
} from "./account-identity-link-http-handler.js";

const session: AuthenticatedAccountLinkSession = {
  accountId: "psz-account-1",
  sessionBindingSecret: "server-side-session-secret-".padEnd(64, "x"),
  transport: "cookie",
};

function createHarness(options: {
  authenticated?: boolean;
  csrfValid?: boolean;
  rateAllowed?: boolean;
  transport?: "cookie" | "bearer";
} = {}) {
  const events: Array<Record<string, unknown>> = [];
  let challengeProvider: "steam" | "eos" | "apple" | "google" | null = null;
  const store: AccountIdentityLinkStore = {
    async createChallenge(challenge) {
      challengeProvider = challenge.provider;
      events.push({ type: "create", challenge });
    },
    async completeLink(input) {
      events.push({ type: "complete", input });
      return input.provider === challengeProvider
        ? { status: "linked" }
        : { status: "challenge_invalid" };
    },
  };
  const steamVerifier = {
    provider: "steam" as const,
    async verifyProof(proof: string, context?: { ticketIdentity?: string }) {
      events.push({ type: "verify", proof, context });
      return { status: "verified" as const, providerSubject: "76561198000000001" };
    },
  };
  const service = createAccountIdentityLinkingService({
    store,
    platformVerifiers: { steam: steamVerifier },
  });
  const handler = createAccountIdentityLinkHttpHandler({
    service,
    authenticate: async (request) => {
      if (options.authenticated === false) return null;
      const transport = options.transport ?? "cookie";
      if (transport === "bearer" && request.headers.get("authorization") !== "Bearer verified-session-token") {
        return null;
      }
      return { ...session, transport };
    },
    verifyCsrf: async () => {
      events.push({ type: "csrf" });
      return options.csrfValid !== false;
    },
    rateLimit: {
      async consume(input) {
        events.push({ type: "rate", action: input.action });
        return options.rateAllowed !== false;
      },
    },
    allowedOrigins: ["https://game.example"],
    enabledProviders: ["steam"],
  });
  return { handler, events };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://api.example" + path, {
    method: "POST",
    headers: {
      origin: "https://game.example",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function postWithoutOrigin(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://api.example" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("lists only the authenticated account's linked providers without exposing provider subjects", async () => {
  const store: AccountIdentityLinkStore = {
    async listLinkedIdentities(accountId) {
      assert.equal(accountId, session.accountId);
      return [{ provider: "steam", linkedAt: "2026-12-15T12:00:00.000Z" }];
    },
    async createChallenge() {},
    async completeLink() { return { status: "linked" }; },
  };
  const service = createAccountIdentityLinkingService({ store, platformVerifiers: {} });
  const handler = createAccountIdentityLinkHttpHandler({
    service,
    authenticate: async () => session,
    verifyCsrf: async () => true,
    rateLimit: { async consume() { return true; } },
    allowedOrigins: ["https://game.example"],
    enabledProviders: ["steam"],
  });
  const response = await handler(new Request("https://api.example/v1/account-links", {
    method: "GET", headers: { origin: "https://game.example" },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    identities: [{ provider: "steam", linkedAt: "2026-12-15T12:00:00.000Z" }],
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("start derives account and session binding exclusively from authenticated server session", async () => {
  const { handler, events } = createHarness();
  const response = await handler(post("/v1/account-links/challenges", { provider: "steam" }));
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const created = events.find((event) => event.type === "create")?.challenge as {
    accountId: string;
    sessionBindingHash: string;
    provider: string;
  };
  assert.equal(created.accountId, session.accountId);
  assert.equal(
    created.sessionBindingHash,
    createHash("sha256").update(session.sessionBindingSecret).digest("hex"),
  );
  assert.equal(created.provider, "steam");
});

test("finish uses provider selected at challenge creation and completes a challenge-bound Steam ticket", async () => {
  const { handler, events } = createHarness();
  const startResponse = await handler(post("/v1/account-links/challenges", { provider: "steam" }));
  const started = await startResponse.json() as { challengeId: string; challengeToken: string };
  const finishResponse = await handler(post(
    `/v1/account-links/challenges/${started.challengeId}/complete`,
    {
      provider: "steam",
      challengeToken: started.challengeToken,
      platformProof: "ab".repeat(32),
    },
  ));
  assert.equal(finishResponse.status, 200);
  assert.deepEqual(await finishResponse.json(), { status: "linked" });
  const verify = events.find((event) => event.type === "verify");
  assert.deepEqual(verify?.context, { ticketIdentity: `psz-link-${started.challengeId}` });
});

test("rejects missing or untrusted Origin before authenticating the session", async () => {
  const { handler, events } = createHarness();
  const response = await handler(post(
    "/v1/account-links/challenges",
    { provider: "steam" },
    { origin: "https://attacker.example" },
  ));
  assert.equal(response.status, 403);
  assert.equal(events.length, 0);
});

test("requires an authenticated session and valid CSRF verification", async () => {
  const unauthenticated = createHarness({ authenticated: false });
  assert.equal((await unauthenticated.handler(post(
    "/v1/account-links/challenges", { provider: "steam" },
  ))).status, 401);

  const csrfRejected = createHarness({ csrfValid: false });
  assert.equal((await csrfRejected.handler(post(
    "/v1/account-links/challenges", { provider: "steam" },
  ))).status, 403);
});


test("accepts verified native Bearer sessions without browser Origin or CSRF", async () => {
  const { handler, events } = createHarness({ transport: "bearer", csrfValid: false });
  const response = await handler(postWithoutOrigin(
    "/v1/account-links/challenges",
    { provider: "steam" },
    { authorization: "Bearer verified-session-token" },
  ));
  assert.equal(response.status, 201);
  assert.equal(events.filter((event) => event.type === "csrf").length, 0);
});

test("cookie sessions still require Origin and CSRF", async () => {
  const { handler } = createHarness();
  const response = await handler(postWithoutOrigin(
    "/v1/account-links/challenges",
    { provider: "steam" },
  ));
  assert.equal(response.status, 403);
});

test("rejects client-supplied account identifiers and disabled providers", async () => {
  const { handler } = createHarness();
  assert.equal((await handler(post(
    "/v1/account-links/challenges",
    { provider: "steam", accountId: "attacker-account" },
  ))).status, 400);
  assert.equal((await handler(post(
    "/v1/account-links/challenges", { provider: "eos" },
  ))).status, 400);
});

test("rate limits challenge creation before invoking the linking service", async () => {
  const { handler, events } = createHarness({ rateAllowed: false });
  const response = await handler(post("/v1/account-links/challenges", { provider: "steam" }));
  assert.equal(response.status, 429);
  assert.equal(events.filter((event) => event.type === "create").length, 0);
});

test("rejects unsupported methods and malformed challenge identifiers", async () => {
  const { handler } = createHarness();
  const get = new Request("https://api.example/v1/account-links/challenges", {
    method: "GET",
    headers: { origin: "https://game.example" },
  });
  assert.equal((await handler(get)).status, 405);
  assert.equal((await handler(post(
    "/v1/account-links/challenges/not-a-uuid/complete",
    { provider: "steam", challengeToken: "a".repeat(43), platformProof: "ab".repeat(32) },
  ))).status, 400);
});


test("native Apple and Google identity linking uses the authenticated Bearer account and provider nonce", async () => {
  for (const provider of ["apple", "google"] as const) {
    let expectedNonce = "";
    let verifiedSubject = "";
    const store: AccountIdentityLinkStore = {
      async createChallenge(challenge) {
        assert.equal(challenge.accountId, session.accountId);
        assert.equal(challenge.provider, provider);
      },
      async completeLink(input) {
        assert.equal(input.accountId, session.accountId);
        assert.equal(input.provider, provider);
        assert.equal(input.providerSubject, verifiedSubject);
        return { status: "linked" };
      },
    };
    const verifier = {
      provider,
      async verifyProof(_proof: string, context?: { nonce?: string }) {
        assert.equal(context?.nonce, expectedNonce);
        verifiedSubject = provider + "-subject-1";
        return { status: "verified" as const, providerSubject: verifiedSubject };
      },
    };
    const service = createAccountIdentityLinkingService({
      store,
      platformVerifiers: { [provider]: verifier },
    });
    const handler = createAccountIdentityLinkHttpHandler({
      service,
      authenticate: async request => request.headers.get("authorization") === "Bearer verified-session-token"
        ? { ...session, transport: "bearer" }
        : null,
      verifyCsrf: async () => false,
      rateLimit: { async consume() { return true; } },
      allowedOrigins: ["https://game.example"],
      enabledProviders: [provider],
    });
    const start = await handler(postWithoutOrigin(
      "/v1/account-links/challenges",
      { provider },
      { authorization: "Bearer verified-session-token" },
    ));
    assert.equal(start.status, 201);
    const challenge = await start.json() as { challengeId: string; challengeToken: string; providerNonce: string };
    if (typeof challenge.providerNonce !== "string") throw new Error("Expected provider nonce.");
    expectedNonce = createHash("sha256").update(challenge.challengeToken, "utf8").digest("base64url");
    if (provider === "apple") {
      assert.equal(challenge.providerNonce, challenge.challengeToken);
    } else {
      assert.equal(challenge.providerNonce, expectedNonce);
    }
    assert.match(expectedNonce, /^[A-Za-z0-9_-]{43}$/);
    const finish = await handler(postWithoutOrigin(
      `/v1/account-links/challenges/${challenge.challengeId}/complete`,
      { provider, challengeToken: challenge.challengeToken, platformProof: "signed-provider-id-token" },
      { authorization: "Bearer verified-session-token" },
    ));
    assert.equal(finish.status, 200);
    assert.deepEqual(await finish.json(), { status: "linked" });
  }
});


test("unlink endpoints require authenticated session, CSRF for cookies, and map last-identity guard", async () => {
  const calls: string[] = [];
  const handler = createAccountIdentityLinkHttpHandler({
    service: {
      async list() { return []; },
      async start() { throw new Error("not used"); },
      async finish() { throw new Error("not used"); },
      async startUnlink(input) {
        calls.push("start:" + input.provider + ":" + input.accountId);
        return {
          challengeId: "123e4567-e89b-42d3-a456-426614174000",
          challengeToken: "a".repeat(43),
          provider: input.provider,
          steamTicketIdentity: "psz-unlink-123e4567-e89b-42d3-a456-426614174000",
          providerNonce: null,
          expiresAt: "2026-01-01T00:05:00.000Z",
        };
      },
      async finishUnlink(input) {
        calls.push("finish:" + input.provider + ":" + input.accountId);
        return { status: "last_identity" as const };
      },
    },
    authenticate: async () => session,
    verifyCsrf: async () => true,
    rateLimit: { async consume(input) { calls.push("rate:" + input.action); return true; } },
    allowedOrigins: ["https://game.example"],
    enabledProviders: ["steam"],
  });
  const start = await handler(post("/v1/account-links/unlink-challenges", { provider: "steam" }));
  assert.equal(start.status, 201);
  const started = await start.json() as { challengeId: string; challengeToken: string };
  const finish = await handler(post(
    "/v1/account-links/unlink-challenges/" + started.challengeId + "/complete",
    { provider: "steam", challengeToken: started.challengeToken, platformProof: "fresh-ticket" },
  ));
  assert.equal(finish.status, 409);
  assert.deepEqual(await finish.json(), { error: "LAST_SIGN_IN_IDENTITY" });
  assert.deepEqual(calls, [
    "rate:start", "start:steam:" + session.accountId,
    "rate:finish", "finish:steam:" + session.accountId,
  ]);
});


test("HTTP handler distinguishes invalid provider proof from provider outage", async () => {
  const handler = createAccountIdentityLinkHttpHandler({
    service: {
      async start() { throw new Error("not used"); },
      async finish() { throw new AccountLinkProofError("invalid"); },
      async startUnlink() { throw new Error("not used"); },
      async finishUnlink() { throw new AccountLinkProofError("unavailable"); },
    },
    authenticate: async () => session,
    verifyCsrf: async () => true,
    rateLimit: { async consume() { return true; } },
    allowedOrigins: ["https://game.example"],
    enabledProviders: ["steam"],
  });
  const challengeId = "123e4567-e89b-42d3-a456-426614174000";
  const body = {
    provider: "steam",
    challengeToken: "a".repeat(43),
    platformProof: "fresh-provider-proof",
  };
  const link = await handler(post(
    `/v1/account-links/challenges/${challengeId}/complete`,
    body,
  ));
  assert.equal(link.status, 401);
  assert.deepEqual(await link.json(), { error: "PLATFORM_PROOF_INVALID" });

  const unlink = await handler(post(
    `/v1/account-links/unlink-challenges/${challengeId}/complete`,
    body,
  ));
  assert.equal(unlink.status, 503);
  assert.deepEqual(await unlink.json(), { error: "PLATFORM_PROVIDER_UNAVAILABLE" });
});


test("HTTP unlink maps Steam-owned inventory protection to a conflict", async () => {
  const handler = createAccountIdentityLinkHttpHandler({
    service: {
      async start() { throw new Error("not used"); },
      async finish() { throw new Error("not used"); },
      async startUnlink() { throw new Error("not used"); },
      async finishUnlink() { return { status: "steam_inventory_present" as const }; },
    },
    authenticate: async () => session,
    verifyCsrf: async () => true,
    rateLimit: { async consume() { return true; } },
    allowedOrigins: ["https://game.example"],
    enabledProviders: ["steam"],
  });
  const response = await handler(post(
    "/v1/account-links/unlink-challenges/123e4567-e89b-42d3-a456-426614174000/complete",
    {
      provider: "steam",
      challengeToken: "a".repeat(43),
      platformProof: "fresh-steam-proof",
    },
  ));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "STEAM_INVENTORY_MUST_BE_RESOLVED_BEFORE_UNLINK",
  });
});
