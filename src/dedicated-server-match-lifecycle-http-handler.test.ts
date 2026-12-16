import assert from "node:assert/strict";
import test from "node:test";
import { createDedicatedServerMatchLifecycleHttpHandler } from "./dedicated-server-match-lifecycle-http-handler.js";

const token = "pszsrv_" + "A".repeat(43);
const processCredential = "pszproc_" + "B".repeat(43);
const matchId = "10000000-0000-4000-8000-000000000001";
const command = { matchId, event: "started", processGeneration: 3, sequence: 0 };

function setup(options: { result?: unknown; throws?: boolean } = {}) {
  const received: unknown[] = [];
  const handler = createDedicatedServerMatchLifecycleHttpHandler({
    store: {
      async recordLifecycleEvent(...args) {
        received.push(args);
        if (options.throws) throw new Error("database details must not leak");
        return (options.result ?? {
          status: "accepted", event: "started",
          leaseExpiresAt: "2026-12-16T03:00:00.000Z", idempotent: false,
        }) as never;
      },
    },
  });
  function request(body: unknown = command, overrides: Record<string, string> = {}) {
    return new Request("https://api.example/internal/matches/lifecycle", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "x-psz-process-credential": processCredential,
        "content-type": "application/json",
        ...overrides,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }
  return { handler, request, received };
}

test("authenticated current Dedicated Server process starts a match and receives its lease expiry", async () => {
  const { handler, request, received } = setup();
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "started", matchId,
    leaseExpiresAt: "2026-12-16T03:00:00.000Z",
    idempotent: false,
  });
  assert.deepEqual(received, [[token, processCredential, command]]);
});

test("match lifecycle endpoint rejects missing credentials, browser origins and invalid payloads", async () => {
  const { handler, request } = setup();
  assert.equal((await handler(request(command, { authorization: "" }))).status, 401);
  assert.equal((await handler(request(command, { "x-psz-process-credential": "" }))).status, 401);
  assert.equal((await handler(request(command, { origin: "https://game.example" }))).status, 403);
  assert.equal((await handler(request({ ...command, processGeneration: 0 }))).status, 400);
  assert.equal((await handler(request({ ...command, extra: true }))).status, 400);
  assert.equal((await handler(request("{"))).status, 400);
});

test("authenticated Dedicated Server can submit a bounded match outcome", async () => {
  const { handler, request, received } = setup({
    result: { status: "accepted", event: "completed", outcome: "team_0_win", idempotent: false },
  });
  const completion = {
    matchId, event: "completed", outcome: "team_0_win", processGeneration: 3, sequence: 8,
  };
  const response = await handler(request(completion));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "completed", matchId, outcome: "team_0_win", idempotent: false,
  });
  assert.deepEqual(received, [[token, processCredential, completion]]);
  assert.equal((await handler(request({ ...completion, outcome: "client_claimed_win" }))).status, 400);
  assert.equal((await handler(request({ ...completion, extra: "not allowed" }))).status, 400);
});

test("match lifecycle maps stale process, invalid match state and storage outage", async () => {
  const stale = setup({ result: { status: "stale_process" } });
  assert.equal((await stale.handler(stale.request())).status, 409);
  const conflict = setup({ result: { status: "match_conflict" } });
  assert.equal((await conflict.handler(conflict.request())).status, 409);
  const unavailable = setup({ throws: true });
  const response = await unavailable.handler(unavailable.request());
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "MATCH_LIFECYCLE_UNAVAILABLE" });
});

test("match lifecycle requires POST and JSON", async () => {
  const { handler } = setup();
  assert.equal((await handler(new Request("https://api.example/internal/matches/lifecycle", { method: "GET" }))).status, 405);
  assert.equal((await handler(new Request("https://api.example/internal/matches/lifecycle", {
    method: "POST", headers: { "content-type": "text/plain" }, body: "x",
  }))).status, 415);
});
