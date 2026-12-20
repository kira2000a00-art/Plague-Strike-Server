import assert from "node:assert/strict";
import test from "node:test";
import { createSteamAuthHttpHandler } from "./steam-auth-http-handler.js";

const token = "pszs_" + "a".repeat(43);
function harness(options: {origin?: string | null; rate?: boolean; status?: "authenticated" | "invalid_proof" | "provider_unavailable"} = {}) {
  const calls: string[] = [];
  const handler = createSteamAuthHttpHandler({
    service: {
      async authenticate(proof) {
        calls.push("authenticate:" + proof);
        if (options.status === "invalid_proof") return { status: "invalid_proof" };
        if (options.status === "provider_unavailable") return { status: "provider_unavailable" };
        return { status: "authenticated", accountId: "account-1", isNewAccount: true,
          session: { token, sessionId: "session-1", expiresAt: "2027-01-01T00:00:00.000Z" } };
      },
    },
    rateLimit: { async consume() { calls.push("rate"); return options.rate !== false; } },
    allowedOrigins: ["https://game.example"],
  });
  return { handler, calls };
}
function req(options: {origin?: string | null; path?: string; method?: string; body?: string; headers?: Record<string,string>} = {}) {
  const method = options.method ?? "POST";
  const headers = new Headers({ "content-type": "application/json", ...(options.headers ?? {}) });
  if (options.origin !== null) headers.set("origin", options.origin ?? "https://game.example");
  return new Request("https://api.example" + (options.path ?? "/v1/auth/steam"), {
    method, headers,
    body: method === "GET" || method === "HEAD" ? undefined : (options.body ?? JSON.stringify({ platformProof: "aabb" })),
  });
}

test("browser login sets HttpOnly Secure cookie and does not expose token in JSON", async () => {
  const { handler } = harness();
  const response = await handler(req());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie") ?? "", /__Host-psz_session=pszs_a{43}/);
  assert.match(response.headers.get("set-cookie") ?? "", /Secure; HttpOnly; SameSite=Lax/);
  const body = await response.json();
  assert.equal(body.accountId, "account-1");
  assert.equal("token" in body, false);
});

test("native login without Origin returns opaque Bearer token", async () => {
  const { handler } = harness();
  const response = await handler(req({ origin: null }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await response.json()).token, token);
});

test("rejects untrusted Origin, cross-site requests and ambient credentials", async () => {
  const { handler, calls } = harness();
  assert.equal((await handler(req({ origin: "https://evil.example" }))).status, 403);
  assert.equal((await handler(req({ headers: { "sec-fetch-site": "cross-site" } }))).status, 403);
  assert.equal((await handler(req({ headers: { cookie: "session=abc" } }))).status, 400);
  assert.equal(calls.length, 0);
});

test("rate limits before provider verification", async () => {
  const { handler, calls } = harness({ rate: false });
  assert.equal((await handler(req())).status, 429);
  assert.deepEqual(calls, ["rate"]);
});

test("rejects malformed request and unsupported HTTP method", async () => {
  const { handler } = harness();
  assert.equal((await handler(req({ method: "GET" }))).status, 405);
  assert.equal((await handler(req({ body: JSON.stringify({ platformProof: "aabb", steamId: "76561198000000001" }) }))).status, 400);
  assert.equal((await handler(req({ body: "{" }))).status, 400);
});

test("maps invalid Steam ticket and provider outage to safe responses", async () => {
  assert.equal((await harness({ status: "invalid_proof" }).handler(req())).status, 401);
  assert.equal((await harness({ status: "provider_unavailable" }).handler(req())).status, 503);
});

test("rejects invalid configuration", () => {
  assert.throws(() => createSteamAuthHttpHandler({
    service: { authenticate: async () => ({ status: "invalid_proof" }) },
    rateLimit: { consume: async () => true },
    allowedOrigins: ["http://insecure.example"],
  }));
});
