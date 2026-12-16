import assert from "node:assert/strict";
import test from "node:test";
import { createMatchmakingTicketHttpHandler } from "./matchmaking-ticket-http-handler.js";

const account = "psz-account-authenticated";
const cookieSession = {
  accountId: account,
  sessionBindingSecret: "b".repeat(64),
  transport: "cookie" as const,
};
const bearerSession = { ...cookieSession, transport: "bearer" as const };

function harness(options: {
  session?: typeof cookieSession | typeof bearerSession | null;
  csrfValid?: boolean;
  rateAllowed?: boolean;
} = {}) {
  const calls: string[] = [];
  const handler = createMatchmakingTicketHttpHandler({
    authenticate: async () => options.session === undefined ? cookieSession : options.session,
    verifyCsrf: async () => { calls.push("csrf"); return options.csrfValid !== false; },
    rateLimit: { consume: async input => {
      calls.push("rate:" + input.action + ":" + input.accountId);
      return options.rateAllowed !== false;
    } },
    allowedOrigins: ["https://game.example"],
    store: {
      enqueue: async command => {
        calls.push("enqueue:" + command.accountId);
        return { status: "created" as const, ticket: {
          ticketId: "ticket-1", requestId: command.requestId, accountId: command.accountId,
          region: command.region, playlist: command.playlist, buildId: command.buildId,
          status: "waiting" as const, matchId: null,
          createdAt: "2026-12-16T00:00:00.000Z", expiresAt: "2026-12-16T00:03:00.000Z",
        } };
      },
      findCurrent: async accountId => {
        calls.push("find:" + accountId);
        return null;
      },
      cancel: async (accountId, requestId) => {
        calls.push("cancel:" + accountId + ":" + requestId);
        return "cancelled" as const;
      },
    },
  });
  return { handler, calls };
}

function createRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://api.example/v1/matchmaking/tickets", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://game.example",
      cookie: "__Host-psz_session=pszs_" + "a".repeat(43), ...headers },
    body: JSON.stringify(body),
  });
}

test("creates a ticket from authenticated session identity, not a client account ID", async () => {
  const { handler, calls } = harness();
  const response = await handler(createRequest({
    requestId: "request-1", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0",
  }));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.ticket.accountId, account);
  assert.equal(body.ticket.status, "waiting");
  assert.ok(calls.includes("enqueue:" + account));
  assert.ok(calls.includes("csrf"));
  assert.ok(calls.includes("rate:matchmaking:" + account));
});

test("rejects extra fields and invalid queue identifiers", async () => {
  const { handler, calls } = harness();
  const response = await handler(createRequest({
    requestId: "request-1", region: "europe", playlist: "mutation-wars",
    buildId: "psz-0.1.0", accountId: "attacker-account",
  }));
  assert.equal(response.status, 400);
  assert.ok(!calls.some(call => call.startsWith("enqueue:")));
});

test("rejects playlists that do not have an implemented matcher", async () => {
  const { handler, calls } = harness();
  const response = await handler(createRequest({
    requestId: "request-biohazard", region: "europe", playlist: "biohazard", buildId: "psz-0.1.0",
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "UNSUPPORTED_PLAYLIST" });
  assert.ok(!calls.some(call => call.startsWith("enqueue:")));
});

test("cookie requests require allowed Origin and CSRF before queue writes", async () => {
  const { handler, calls } = harness({ csrfValid: false });
  const response = await handler(createRequest({
    requestId: "request-1", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0",
  }));
  assert.equal(response.status, 403);
  assert.ok(!calls.some(call => call.startsWith("enqueue:")));
});

test("native bearer requests do not require browser Origin or CSRF", async () => {
  const { handler, calls } = harness({ session: bearerSession });
  const request = new Request("https://api.example/v1/matchmaking/tickets", {
    method: "POST", headers: { authorization: "Bearer pszs_" + "a".repeat(43), "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "request-1", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0",
    }),
  });
  assert.equal((await handler(request)).status, 201);
  assert.ok(!calls.includes("csrf"));
});

test("current ticket and cancellation are scoped to the authenticated account", async () => {
  const { handler, calls } = harness();
  const current = await handler(new Request("https://api.example/v1/matchmaking/tickets/current", {
    headers: { origin: "https://game.example", cookie: "__Host-psz_session=pszs_" + "a".repeat(43) },
  }));
  assert.equal(current.status, 200);
  assert.deepEqual(await current.json(), { ticket: null });
  const cancelled = await handler(new Request("https://api.example/v1/matchmaking/tickets/current/cancel", {
    method: "POST", headers: {
      origin: "https://game.example", cookie: "__Host-psz_session=pszs_" + "a".repeat(43),
      "content-type": "application/json",
    },
    body: JSON.stringify({ requestId: "request-to-cancel" }),
  }));
  assert.equal(cancelled.status, 200);
  assert.ok(calls.includes("find:" + account));
  assert.ok(calls.includes("cancel:" + account + ":request-to-cancel"));
});

test("requires exactly one valid request ID to cancel a matchmaking ticket", async () => {
  const { handler, calls } = harness();
  const response = await handler(new Request("https://api.example/v1/matchmaking/tickets/current/cancel", {
    method: "POST",
    headers: {
      origin: "https://game.example",
      cookie: "__Host-psz_session=pszs_" + "a".repeat(43),
      "content-type": "application/json",
    },
    body: JSON.stringify({ requestId: "../other-ticket", accountId: account }),
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "INVALID_REQUEST_BODY" });
  assert.ok(!calls.some(call => call.startsWith("cancel:")));
});

test("rejects a new queue ticket while the authenticated account has an active match", async () => {
  const handler = createMatchmakingTicketHttpHandler({
    authenticate: async () => cookieSession,
    verifyCsrf: async () => true,
    rateLimit: { consume: async () => true },
    allowedOrigins: ["https://game.example"],
    store: {
      enqueue: async () => ({
        status: "already_in_match" as const,
        matchId: "11111111-1111-4111-8111-111111111111",
        matchStatus: "allocation_pending" as const,
      }),
      findCurrent: async () => null,
      cancel: async () => "not_found" as const,
    },
  });
  const response = await handler(createRequest({
    requestId: "request-new", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0",
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "MATCH_ALREADY_ASSIGNED",
    matchId: "11111111-1111-4111-8111-111111111111",
    matchStatus: "allocation_pending",
  });
});

test("returns method-not-allowed for a known route with the wrong method", async () => {
  const { handler, calls } = harness();
  const response = await handler(new Request("https://api.example/v1/matchmaking/tickets/current", {
    method: "POST",
    headers: { origin: "https://game.example", cookie: "__Host-psz_session=pszs_" + "a".repeat(43) },
  }));
  assert.equal(response.status, 405);
  assert.deepEqual(calls, []);
});

test("fails closed on authentication and rate-limit failures", async () => {
  const unauthenticated = harness({ session: null });
  assert.equal((await unauthenticated.handler(createRequest({
    requestId: "request-1", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0",
  }))).status, 401);
  const limited = harness({ rateAllowed: false });
  assert.equal((await limited.handler(createRequest({
    requestId: "request-1", region: "europe", playlist: "mutation-wars", buildId: "psz-0.1.0",
  }))).status, 429);
  assert.ok(!limited.calls.some(call => call.startsWith("enqueue:")));
});
