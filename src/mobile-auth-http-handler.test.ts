import assert from "node:assert/strict";
import test from "node:test";
import { createMobileAuthHttpHandler } from "./mobile-auth-http-handler.js";

const token = "pszs_" + "a".repeat(43);
const challengeId = "10000000-0000-4000-8000-000000000001";

function harness(options: { origin?: string | null; rate?: boolean } = {}) {
  const calls: string[] = [];
  const handler = createMobileAuthHttpHandler({
    provider: "apple",
    service: {
      async createChallenge() {
        calls.push("challenge");
        return { challengeId, provider: "apple" as const, nonce: "n".repeat(43), expiresAt: "2027-01-01T00:05:00.000Z" };
      },
      async authenticate(input) {
        calls.push("authenticate:" + input.challengeId);
        return {
          status: "authenticated" as const,
          provider: "apple" as const,
          accountId: "psz-account-1",
          isNewAccount: true,
          session: { token, sessionId: "session-1", expiresAt: "2027-01-01T00:00:00.000Z" },
        };
      },
    },
    rateLimit: { async consume() { calls.push("rate"); return options.rate !== false; } },
    allowedOrigins: ["https://game.example"],
  });
  return { handler, calls };
}

function request(path: string, options: { origin?: string | null; method?: string; body?: string; headers?: Record<string, string> } = {}) {
  const method = options.method ?? "POST";
  const headers = new Headers({ "content-type": "application/json", ...(options.headers ?? {}) });
  if (options.origin !== null) headers.set("origin", options.origin ?? "https://game.example");
  return new Request("https://api.example" + path, {
    method, headers,
    body: method === "GET" || method === "HEAD" ? undefined : (options.body ?? "{}"),
  });
}

test("issues a short-lived nonce challenge to native clients", async () => {
  const h = harness();
  const response = await h.handler(request("/v1/auth/apple/challenge", { origin: null }));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.challengeId, challengeId);
  assert.equal(body.nonce, "n".repeat(43));
  assert.equal(body.status, "challenge_created");
});

test("native Apple login returns a Bearer token only after challenge verification", async () => {
  const h = harness({ origin: null });
  const response = await h.handler(request("/v1/auth/apple", {
    origin: null,
    body: JSON.stringify({ challengeId, idToken: "a".repeat(32) }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).token, token);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(h.calls, ["rate", "authenticate:" + challengeId]);
});

test("browser Apple login sets Secure HttpOnly cookie and hides bearer token", async () => {
  const h = harness();
  const response = await h.handler(request("/v1/auth/apple", {
    body: JSON.stringify({ challengeId, idToken: "a".repeat(32) }),
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie") ?? "", /Secure; HttpOnly; SameSite=Lax/);
  assert.equal("token" in await response.json(), false);
});

test("rejects cross-origin, cross-site and ambient credentials before rate limiting", async () => {
  const h = harness();
  assert.equal((await h.handler(request("/v1/auth/apple/challenge", { origin: "https://evil.example" }))).status, 403);
  assert.equal((await h.handler(request("/v1/auth/apple/challenge", { headers: { "sec-fetch-site": "cross-site" } }))).status, 403);
  assert.equal((await h.handler(request("/v1/auth/apple/challenge", { headers: { cookie: "x=y" } }))).status, 400);
  assert.deepEqual(h.calls, []);
});

test("rate limits challenge creation and rejects extra request fields", async () => {
  assert.equal((await harness({ rate: false }).handler(request("/v1/auth/apple/challenge"))).status, 429);
  const h = harness();
  assert.equal((await h.handler(request("/v1/auth/apple", {
    body: JSON.stringify({ challengeId, idToken: "a".repeat(32), accountId: "attacker" }),
  }))).status, 400);
});
