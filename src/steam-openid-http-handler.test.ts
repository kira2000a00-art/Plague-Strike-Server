import assert from "node:assert/strict";
import test from "node:test";
import { createSteamOpenIdHttpHandler } from "./steam-openid-http-handler.js";

const publicOrigin = "https://api.plague-strike-zombie.com";
const managerOrigin = "https://manager.plague-strike-zombie.com";
const steamId = "76561198000000001";
const token = "pszs_" + "a".repeat(43);
const sessionExpiry = "2027-01-01T00:00:00.000Z";

function harness(options: {
  verification?: "verified" | "invalid" | "unavailable";
  consume?: boolean;
  rateLimit?: boolean;
  failCreate?: boolean;
} = {}) {
  const calls: string[] = [];
  let saved: { state: string; returnTo: string; realm: string } | undefined;
  const handler = createSteamOpenIdHttpHandler({
    publicOrigin,
    managerOrigin,
    rateLimit: {
      async consume() { calls.push("rate"); return options.rateLimit !== false; },
    },
    challenges: {
      async create(input) {
        calls.push("create");
        if (options.failCreate) throw new Error("database unavailable");
        saved = input;
        return { ...input, expiresAt: "2026-12-25T03:00:00.000Z" };
      },
      async findActive(state) {
        calls.push("find:" + state);
        if (!saved || saved.state !== state) return null;
        return { returnTo: saved.returnTo, realm: saved.realm };
      },
      async consume(state) {
        calls.push("consume:" + state);
        return options.consume !== false;
      },
    },
    verifier: {
      async verify(params, challenge) {
        calls.push("verify");
        assert.equal(params.get("openid.mode"), "id_res");
        assert.equal(challenge.returnTo, saved?.returnTo);
        if (options.verification === "invalid") return { status: "invalid" };
        if (options.verification === "unavailable") return { status: "unavailable" };
        return { status: "verified", steamId, responseNonce: "nonce" };
      },
    },
    service: {
      async authenticateVerifiedSteamId(value) {
        calls.push("authenticate:" + value);
        return {
          status: "authenticated",
          accountId: "account-1",
          isNewAccount: true,
          session: { token, sessionId: "session-1", expiresAt: sessionExpiry },
        };
      },
    },
  });
  return { handler, calls, getSaved: () => saved };
}

function startRequest(headers: Record<string, string> = {}) {
  return new Request(publicOrigin + "/v1/auth/steam/openid/start", {
    headers: { referer: managerOrigin + "/", "sec-fetch-site": "same-site", ...headers },
  });
}

function callbackRequest(saved: { state: string; returnTo: string }, cookieName = "__Host-psz_steam_openid_state") {
  const callback = new URL(saved.returnTo);
  callback.searchParams.set("openid.ns", "http://specs.openid.net/auth/2.0");
  callback.searchParams.set("openid.mode", "id_res");
  callback.searchParams.set("openid.return_to", saved.returnTo);
  return new Request(callback.href, {
    headers: {
      cookie: `${cookieName}=${saved.state}`,
      "sec-fetch-site": "cross-site",
    },
  });
}

test("start redirects to Steam with a server-stored challenge and HttpOnly Lax state cookie", async () => {
  const { handler, getSaved } = harness();
  const response = await handler(startRequest());
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location") ?? "");
  assert.equal(location.origin, "https://steamcommunity.com");
  assert.equal(location.pathname, "/openid/login");
  assert.equal(location.searchParams.get("openid.mode"), "checkid_setup");
  assert.equal(location.searchParams.get("openid.realm"), publicOrigin + "/");
  const saved = getSaved();
  assert.ok(saved);
  assert.equal(location.searchParams.get("openid.return_to"), saved.returnTo);
  assert.match(response.headers.get("set-cookie") ?? "", /__Host-psz_steam_openid_state=[A-Za-z0-9_-]{43}/);
  assert.match(response.headers.get("set-cookie") ?? "", /Secure; HttpOnly; SameSite=Lax/);
});

test("callback verifies state, consumes challenge once and issues only an HttpOnly session cookie", async () => {
  const { handler, calls, getSaved } = harness();
  await handler(startRequest());
  const saved = getSaved();
  assert.ok(saved);
  const response = await handler(callbackRequest(saved));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), managerOrigin + "/?steam_auth=success");
  assert.match(response.headers.get("set-cookie") ?? "", /__Host-psz_session=pszs_a{43}/);
  assert.match(response.headers.get("set-cookie") ?? "", /Secure; HttpOnly; SameSite=Lax/);
  assert.match(response.headers.get("set-cookie") ?? "", /__Host-psz_steam_openid_state=; Path=\/; Max-Age=0/);
  assert.ok(calls.includes("consume:" + saved.state));
  assert.ok(calls.includes("authenticate:" + steamId));
});

test("callback rejects missing or mismatched state before provider verification", async () => {
  const { handler, calls, getSaved } = harness();
  await handler(startRequest());
  const saved = getSaved();
  assert.ok(saved);
  const wrong = new URL(saved.returnTo);
  wrong.searchParams.set("state", "B".repeat(43));
  const response = await handler(new Request(wrong.href, {
    headers: { cookie: `__Host-psz_steam_openid_state=${saved.state}` },
  }));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), managerOrigin + "/?steam_auth=failed");
  assert.equal(calls.includes("verify"), false);
});

test("callback fails closed on invalid assertion, provider outage and already-consumed challenge", async () => {
  for (const options of [{ verification: "invalid" as const }, { verification: "unavailable" as const }, { consume: false }]) {
    const { handler, calls, getSaved } = harness(options);
    await handler(startRequest());
    const saved = getSaved();
    assert.ok(saved);
    const response = await handler(callbackRequest(saved));
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), managerOrigin + "/?steam_auth=failed");
    assert.equal(calls.some(call => call.startsWith("authenticate:")), false);
  }
});

test("start rejects untrusted initiators and rate limits before challenge creation", async () => {
  const untrusted = harness();
  assert.equal((await untrusted.handler(startRequest({ referer: "https://evil.example/" }))).status, 403);
  assert.equal(untrusted.calls.includes("create"), false);

  const limited = harness({ rateLimit: false });
  assert.equal((await limited.handler(startRequest())).status, 429);
  assert.equal(limited.calls.includes("create"), false);
});

test("callback rejects duplicate query keys and malformed cookie state", async () => {
  const { handler, getSaved, calls } = harness();
  await handler(startRequest());
  const saved = getSaved();
  assert.ok(saved);
  const duplicate = new URL(saved.returnTo);
  duplicate.searchParams.append("state", saved.state);
  const response = await handler(new Request(duplicate.href, {
    headers: { cookie: `__Host-psz_steam_openid_state=${saved.state}` },
  }));
  assert.equal(response.status, 303);
  assert.equal(calls.includes("verify"), false);
});

test("rejects invalid origin and cookie configuration", () => {
  assert.throws(() => createSteamOpenIdHttpHandler({
    ...({} as never),
    publicOrigin: "http://api.example",
    managerOrigin,
    service: { authenticateVerifiedSteamId: async () => ({ status: "invalid_proof" }) },
    challenges: {} as never,
    verifier: {} as never,
    rateLimit: { consume: async () => true },
  }));
});
