import assert from "node:assert/strict";
import test from "node:test";
import { createApiHttpApplication } from "./api-http-application.js";

const binding = "a".repeat(64);
function makeApp() {
  const calls: string[] = [];
  const app = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async request => request.headers.has("cookie")
      ? { accountId: "account-1", sessionBindingSecret: binding, transport: "cookie" }
      : null,
    csrf: { issue: value => "csrf-for-" + value.slice(0, 4) },
    steamAuth: async () => { calls.push("steam"); return new Response("steam"); },
    sessions: async () => { calls.push("sessions"); return new Response("sessions"); },
    accountLinks: async () => { calls.push("account-links"); return new Response("account-links"); },
  });
  return { app, calls };
}
test("routes authentication, sessions and account linking through one application", async () => {
  const { app, calls } = makeApp();
  assert.equal(await (await app(new Request("https://api.example/v1/auth/steam", { method: "POST" }))).text(), "steam");
  assert.equal(await (await app(new Request("https://api.example/v1/session/rotate", { method: "POST" }))).text(), "sessions");
  assert.equal(await (await app(new Request("https://api.example/v1/account-links/challenges", { method: "POST" }))).text(), "account-links");
  assert.deepEqual(calls, ["steam", "sessions", "account-links"]);
});
test("issues CSRF token only to an authenticated same-origin browser session", async () => {
  const { app } = makeApp();
  const response = await app(new Request("https://api.example/v1/session/csrf", {
    headers: { origin: "https://game.example", cookie: "__Host-psz_session=pszs_" + "a".repeat(43) },
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).csrfToken, "csrf-for-aaaa");
  assert.equal((await app(new Request("https://api.example/v1/session/csrf", { headers: { origin: "https://evil.example", cookie: "x=y" } }))).status, 403);
  assert.equal((await app(new Request("https://api.example/v1/session/csrf", { headers: { origin: "https://game.example" } }))).status, 401);
});
test("health endpoint is liveness only and rejects HTTP URLs", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/health/live"))).status, 200);
  assert.equal((await app(new Request("http://api.example/health/live"))).status, 400);
});
test("rejects unknown routes and invalid origin configuration", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/unknown"))).status, 404);
  assert.throws(() => createApiHttpApplication({
    allowedOrigins: ["http://game.example"], authenticate: async () => null,
    csrf: { issue: () => "x" }, steamAuth: async () => new Response(), sessions: async () => new Response(),
    accountLinks: async () => new Response(),
  }));
});

test("readiness endpoint checks PostgreSQL separately from liveness", async () => {
  let available = true;
  const app = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response(),
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
    readinessCheck: async () => { if (!available) throw new Error("database unavailable"); },
  });
  assert.equal((await app(new Request("https://api.example/health/live"))).status, 200);
  assert.equal((await app(new Request("https://api.example/health/ready"))).status, 200);
  available = false;
  assert.equal((await app(new Request("https://api.example/health/ready"))).status, 503);
  assert.equal((await app(new Request("https://api.example/health/live"))).status, 200);
});
