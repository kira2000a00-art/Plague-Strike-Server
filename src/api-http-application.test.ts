import assert from "node:assert/strict";
import test from "node:test";
import { createApiHttpApplication } from "./api-http-application.js";

const binding = "a".repeat(64);
const serverId = "10000000-0000-4000-8000-000000000001";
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
    matchmakingTickets: async () => { calls.push("matchmaking"); return new Response("matchmaking"); },
  });
  return { app, calls };
}
test("routes authentication, sessions and account linking through one application", async () => {
  const { app, calls } = makeApp();
  assert.equal(await (await app(new Request("https://api.example/v1/auth/steam", { method: "POST" }))).text(), "steam");
  assert.equal(await (await app(new Request("https://api.example/v1/session/rotate", { method: "POST" }))).text(), "sessions");
  assert.equal(await (await app(new Request("https://api.example/v1/account-links", { method: "GET" }))).text(), "account-links");
  assert.equal(await (await app(new Request("https://api.example/v1/account-links/challenges", { method: "POST" }))).text(), "account-links");
  assert.equal(await (await app(new Request("https://api.example/v1/matchmaking/tickets", { method: "POST" }))).text(), "matchmaking");
  assert.deepEqual(calls, ["steam", "sessions", "account-links", "account-links", "matchmaking"]);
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

test("CORS preflight permits only configured origins, methods and headers", async () => {
  const { app } = makeApp();
  const response = await app(new Request("https://api.example/v1/session/rotate", {
    method: "OPTIONS",
    headers: {
      origin: "https://game.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type, x-psz-csrf",
    },
  }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://game.example");
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  assert.match(response.headers.get("access-control-allow-headers") ?? "", /X-PSZ-CSRF/i);
  const listingUpdate = await app(new Request("https://api.example/v1/community-servers/" + serverId + "/listing", {
    method: "OPTIONS",
    headers: {
      origin: "https://game.example",
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type, x-psz-csrf",
    },
  }));
  assert.equal(listingUpdate.status, 204);
  assert.match(listingUpdate.headers.get("access-control-allow-methods") ?? "", /PUT/);
  assert.equal((await app(new Request("https://api.example/v1/session/rotate", {
    method: "OPTIONS",
    headers: { origin: "https://game.example", "access-control-request-method": "DELETE" },
  }))).status, 403);
  assert.equal((await app(new Request("https://api.example/v1/session/rotate", {
    method: "OPTIONS",
    headers: { origin: "https://game.example", "access-control-request-method": "POST", "access-control-request-headers": "x-evil-header" },
  }))).status, 403);
  assert.equal((await app(new Request("https://api.example/v1/session/rotate", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
  }))).status, 403);
});

test("adds credentialed CORS headers only for exact allowlisted origins", async () => {
  const { app } = makeApp();
  const allowed = await app(new Request("https://api.example/v1/auth/steam", {
    method: "POST", headers: { origin: "https://game.example" },
  }));
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://game.example");
  assert.equal(allowed.headers.get("access-control-allow-credentials"), "true");
  assert.equal((await app(new Request("https://api.example/v1/auth/steam", {
    method: "POST", headers: { origin: "https://attacker.example" },
  }))).status, 403);
  const serverToServer = await app(new Request("https://api.example/health/live"));
  assert.equal(serverToServer.headers.get("access-control-allow-origin"), null);
});

test("routes private reservation issuance only when the runtime explicitly provides the handler", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/internal/reservations", {
    method: "POST",
  }))).status, 404);

  const appWithReservation = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response(),
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
    reservationIssue: async request => new Response(JSON.stringify({
      method: request.method,
      path: new URL(request.url).pathname,
    }), { headers: { "content-type": "application/json" } }),
  });
  const response = await appWithReservation(new Request("https://api.example/internal/reservations", {
    method: "POST",
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    method: "POST",
    path: "/internal/reservations",
  });
});


test("routes Apple and Google login only when the runtime provides their handlers", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/v1/auth/apple/challenge", {
    method: "POST",
  }))).status, 404);
  assert.equal((await app(new Request("https://api.example/v1/auth/google", {
    method: "POST",
  }))).status, 404);

  const calls: string[] = [];
  const configured = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response("steam"),
    mobileAuthApple: async request => {
      calls.push(new URL(request.url).pathname);
      return new Response("apple");
    },
    mobileAuthGoogle: async request => {
      calls.push(new URL(request.url).pathname);
      return new Response("google");
    },
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
  });
  assert.equal(await (await configured(new Request("https://api.example/v1/auth/apple/challenge", {
    method: "POST",
  }))).text(), "apple");
  assert.equal(await (await configured(new Request("https://api.example/v1/auth/google", {
    method: "POST",
  }))).text(), "google");
  assert.deepEqual(calls, ["/v1/auth/apple/challenge", "/v1/auth/google"]);
});


test("routes the player-facing admission grant endpoint only when configured", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/v1/admission/grant", {
    method: "POST",
  }))).status, 404);

  let calls = 0;
  const configured = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response("steam"),
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
    playerAdmissionIssue: async request => {
      calls += 1;
      return new Response(new URL(request.url).pathname);
    },
  });
  const response = await configured(new Request("https://api.example/v1/admission/grant", {
    method: "POST",
  }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "/v1/admission/grant");
  assert.equal(calls, 1);
});


test("routes trusted Dedicated Server match lifecycle only when configured", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/internal/matches/lifecycle", { method: "POST" }))).status, 404);
  let calls = 0;
  const configured = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response(),
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
    dedicatedServerMatchLifecycle: async () => { calls += 1; return new Response("accepted"); },
  });
  const response = await configured(new Request("https://api.example/internal/matches/lifecycle", { method: "POST" }));
  assert.equal(await response.text(), "accepted");
  assert.equal(calls, 1);
});

test("routes owner community server listing through the Community Agent handler", async () => {
  const calls: string[] = [];
  const app = createApiHttpApplication({
    allowedOrigins: ["https://manager.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response(),
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
    communityAgent: async request => {
      calls.push(new URL(request.url).pathname);
      return new Response(JSON.stringify({ servers: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  const response = await app(new Request("https://api.example/v1/community-servers/owned", {
    method: "GET",
    headers: { origin: "https://manager.example" },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  assert.deepEqual(await response.json(), { servers: [] });
  const update = await app(new Request(`https://api.example/v1/community-servers/${serverId}/listing`, {
    method: "PUT",
    headers: { origin: "https://manager.example", "content-type": "application/json" },
    body: JSON.stringify({
      enabled: false, address: null, gamePort: null, queryPort: null,
      maxPlayers: null, region: "unknown", passwordProtected: false, tags: [],
    }),
  }));
  assert.equal(update.status, 200);
  assert.deepEqual(calls, ["/v1/community-servers/owned", `/v1/community-servers/${serverId}/listing`]);
});


test("routes Steam OpenID start and callback only when the runtime configures the handler", async () => {
  const { app } = makeApp();
  assert.equal((await app(new Request("https://api.example/v1/auth/steam/openid/start"))).status, 404);
  const paths: string[] = [];
  const configured = createApiHttpApplication({
    allowedOrigins: ["https://game.example"],
    authenticate: async () => null,
    csrf: { issue: () => "unused" },
    steamAuth: async () => new Response("ticket-auth"),
    steamOpenId: async request => {
      paths.push(new URL(request.url).pathname);
      return new Response("openid");
    },
    sessions: async () => new Response(),
    accountLinks: async () => new Response(),
  });
  assert.equal(await (await configured(new Request("https://api.example/v1/auth/steam/openid/start"))).text(), "openid");
  const steamCallback = await configured(new Request("https://api.example/v1/auth/steam/openid/callback", {
    headers: { origin: "https://steamcommunity.com" },
  }));
  assert.equal(await steamCallback.text(), "openid");
  assert.equal(steamCallback.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(paths, [
    "/v1/auth/steam/openid/start",
    "/v1/auth/steam/openid/callback",
  ]);
});
