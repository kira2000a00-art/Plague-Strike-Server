import assert from "node:assert/strict";
import test from "node:test";
import {
  createSessionHttpHandler,
  type AuthenticatedSessionRequest,
} from "./session-http-handler.js";

const session: AuthenticatedSessionRequest = {
  accountId: "psz-account-1",
  sessionBindingSecret: "server-session-binding-secret".padEnd(64, "x"),
  transport: "cookie",
};
const token = "pszs_" + "a".repeat(43);
const rotatedToken = "pszs_" + "b".repeat(43);

function harness(options: {
  transport?: "cookie" | "bearer";
  authenticated?: boolean;
  csrfValid?: boolean;
  rateAllowed?: boolean;
} = {}) {
  const calls: string[] = [];
  const handler = createSessionHttpHandler({
    service: {
      async extend(value) {
        calls.push("extend:" + value);
        return { expiresAt: "2027-01-01T00:00:00.000Z" };
      },
      async rotate(value) {
        calls.push("rotate:" + value);
        return { token: rotatedToken, sessionId: "session-1", expiresAt: "2027-01-01T00:00:00.000Z" };
      },
      async revoke(value) {
        calls.push("revoke:" + value);
        return true;
      },
    },
    authenticate: async () => {
      if (options.authenticated === false) return null;
      return { ...session, transport: options.transport ?? "cookie" };
    },
    verifyCsrf: async () => {
      calls.push("csrf");
      return options.csrfValid !== false;
    },
    rateLimit: {
      async consume(input) {
        calls.push("rate:" + input.action);
        return options.rateAllowed !== false;
      },
    },
    allowedOrigins: ["https://game.example"],
  });
  return { handler, calls };
}

function request(path: string, options: {
  transport?: "cookie" | "bearer";
  origin?: string | null;
  method?: string;
  authorization?: string;
  cookie?: string;
  body?: string | null;
} = {}) {
  const headers = new Headers();
  if (options.origin !== null) headers.set("origin", options.origin ?? "https://game.example");
  if (options.transport === "bearer") {
    headers.set("authorization", options.authorization ?? `Bearer ${token}`);
  } else if (options.cookie !== null) {
    headers.set("cookie", options.cookie ?? `__Host-psz_session=${token}`);
  }
  return new Request("https://api.example" + path, {
    method: options.method ?? "POST",
    headers,
    body: options.body ?? null,
  });
}

test("cookie rotation sets a secure replacement cookie and never returns token in JSON", async () => {
  const { handler, calls } = harness();
  const response = await handler(request("/v1/session/rotate"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("set-cookie") ?? "", /__Host-psz_session=pszs_b{43}/);
  assert.match(response.headers.get("set-cookie") ?? "", /Secure; HttpOnly; SameSite=Lax/);
  assert.deepEqual(await response.json(), { status: "rotated", expiresAt: "2027-01-01T00:00:00.000Z" });
  assert.ok(calls.includes("rotate:" + token));
});

test("native Bearer rotation returns replacement token without setting a cookie", async () => {
  const { handler } = harness({ transport: "bearer" });
  const response = await handler(request("/v1/session/rotate", { transport: "bearer", origin: null }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await response.json() as { token: string }).token, rotatedToken);
});

test("cookie extension refreshes expiry cookie while retaining the current token", async () => {
  const { handler } = harness();
  const response = await handler(request("/v1/session/extend"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie") ?? "", /__Host-psz_session=pszs_a{43}/);
  assert.deepEqual(await response.json(), { status: "extended", expiresAt: "2027-01-01T00:00:00.000Z" });
});

test("cookie logout revokes the session and clears the cookie", async () => {
  const { handler, calls } = harness();
  const response = await handler(request("/v1/session/revoke"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.deepEqual(await response.json(), { status: "revoked" });
  assert.ok(calls.includes("revoke:" + token));
});

test("cookie transport requires an allowed Origin and CSRF verification", async () => {
  const missingOrigin = harness();
  assert.equal((await missingOrigin.handler(request("/v1/session/rotate", { origin: null }))).status, 403);
  const rejected = harness({ csrfValid: false });
  assert.equal((await rejected.handler(request("/v1/session/rotate"))).status, 403);
  assert.ok(!rejected.calls.some(call => call.startsWith("rotate:")));
});

test("native Bearer transport does not require browser Origin or CSRF", async () => {
  const { handler, calls } = harness({ transport: "bearer", csrfValid: false });
  const response = await handler(request("/v1/session/revoke", { transport: "bearer", origin: null }));
  assert.equal(response.status, 200);
  assert.ok(!calls.includes("csrf"));
});

test("rejects an untrusted Origin before authentication", async () => {
  const { handler, calls } = harness();
  const response = await handler(request("/v1/session/rotate", { origin: "https://evil.example" }));
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("requires authentication and applies rate limits before session operations", async () => {
  const unauthenticated = harness({ authenticated: false });
  assert.equal((await unauthenticated.handler(request("/v1/session/rotate"))).status, 401);
  const limited = harness({ rateAllowed: false });
  assert.equal((await limited.handler(request("/v1/session/rotate"))).status, 429);
  assert.ok(!limited.calls.some(call => call.startsWith("rotate:")));
});

test("rejects wrong methods, request bodies, HTTP and malformed credential ambiguity", async () => {
  const { handler } = harness();
  assert.equal((await handler(request("/v1/session/rotate", { method: "GET" }))).status, 405);
  assert.equal((await handler(request("/v1/session/rotate", { body: "{}" }))).status, 400);
  const http = new Request("http://api.example/v1/session/rotate", {
    method: "POST", headers: { origin: "https://game.example", cookie: `__Host-psz_session=${token}` },
  });
  assert.equal((await handler(http)).status, 400);
  const duplicate = request("/v1/session/rotate", {
    cookie: `__Host-psz_session=${token}; __Host-psz_session=${token}`,
  });
  assert.equal((await handler(duplicate)).status, 401);
});

test("rejects invalid configuration and authentication transport mismatch", async () => {
  assert.throws(() => createSessionHttpHandler({
    service: { extend: async () => null, rotate: async () => null, revoke: async () => false },
    authenticate: async () => null,
    verifyCsrf: async () => false,
    rateLimit: { consume: async () => true },
    allowedOrigins: ["http://insecure.example"],
  }));
  const mismatch = harness({ transport: "bearer" });
  assert.equal((await mismatch.handler(request("/v1/session/rotate"))).status, 401);
});
