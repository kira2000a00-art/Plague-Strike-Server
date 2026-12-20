import assert from "node:assert/strict";
import test from "node:test";
import { createDedicatedServerHeartbeatHttpHandler } from "./dedicated-server-heartbeat-http-handler.js";

const token = "pszsrv_" + "A".repeat(43);
const processCredential = "pszproc_" + "B".repeat(43);
const heartbeat = { processGeneration: 1, sequence: 7, status: "ready", currentPlayers: 4 };
const serverInstanceId = "10000000-0000-4000-8000-000000000001";

function request(body: string, authorization = "Bearer " + token, extra: Record<string, string> = {}) {
  return new Request("https://api.example/internal/servers/heartbeat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization,
      "x-psz-process-credential": processCredential,
      ...extra,
    },
    body,
  });
}

test("valid heartbeat bearer credential updates the registry and returns the server identity", async () => {
  let received: unknown;
  const handler = createDedicatedServerHeartbeatHttpHandler({
    registry: {
      async heartbeat(rawToken, rawProcessCredential, value) {
        received = { rawToken, rawProcessCredential, value };
        return { status: "accepted", serverInstanceId, serverStatus: "ready" };
      },
    },
  });
  const response = await handler(request(JSON.stringify(heartbeat)));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "accepted",
    serverInstanceId,
    serverStatus: "ready",
  });
  assert.deepEqual(received, { rawToken: token, rawProcessCredential: processCredential, value: heartbeat });
});

test("heartbeat endpoint rejects missing credentials, browser origins and invalid payloads", async () => {
  const handler = createDedicatedServerHeartbeatHttpHandler({
    registry: {
      async heartbeat() {
        return { status: "accepted", serverInstanceId, serverStatus: "ready" };
      },
    },
  });
  assert.equal((await handler(request(JSON.stringify(heartbeat), ""))).status, 401);
  assert.equal((await handler(request(JSON.stringify(heartbeat), "Bearer invalid"))).status, 401);
  assert.equal((await handler(request(JSON.stringify(heartbeat), "Bearer " + token, { "x-psz-process-credential": "" }))).status, 401);
  assert.equal((await handler(request(JSON.stringify(heartbeat), "Bearer " + token, {
    origin: "https://game.example",
  }))).status, 403);
  assert.equal((await handler(request(JSON.stringify({ ...heartbeat, maxPlayers: 999 })))).status, 400);
  assert.equal((await handler(request(JSON.stringify({ sequence: 8, status: "ready", currentPlayers: 4 })))).status, 400);
  assert.equal((await handler(request(JSON.stringify({ ...heartbeat, status: "allocated" })))).status, 400);
  assert.equal((await handler(request("{"))).status, 400);
});

test("heartbeat endpoint maps replay, unknown credentials and registry outages safely", async () => {
  const replay = createDedicatedServerHeartbeatHttpHandler({
    registry: { async heartbeat() { return { status: "replayed" }; } },
  });
  assert.equal((await replay(request(JSON.stringify(heartbeat)))).status, 409);

  const missing = createDedicatedServerHeartbeatHttpHandler({
    registry: { async heartbeat() { return { status: "not_found" }; } },
  });
  assert.equal((await missing(request(JSON.stringify(heartbeat)))).status, 401);

  const stale = createDedicatedServerHeartbeatHttpHandler({
    registry: { async heartbeat() { return { status: "stale_process" }; } },
  });
  const staleResponse = await stale(request(JSON.stringify(heartbeat)));
  assert.equal(staleResponse.status, 409);
  assert.deepEqual(await staleResponse.json(), { error: "HEARTBEAT_STALE_PROCESS" });

  const unavailable = createDedicatedServerHeartbeatHttpHandler({
    registry: { async heartbeat() { throw new Error("database details must not leak"); } },
  });
  const response = await unavailable(request(JSON.stringify(heartbeat)));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "HEARTBEAT_UNAVAILABLE" });
});

test("heartbeat endpoint rejects wrong methods and media types", async () => {
  const handler = createDedicatedServerHeartbeatHttpHandler({
    registry: { async heartbeat() { return { status: "replayed" }; } },
  });
  const base = "https://api.example/internal/servers/heartbeat";
  assert.equal((await handler(new Request(base, { method: "GET" }))).status, 405);
  assert.equal((await handler(new Request(base, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "text/plain" },
    body: "hello",
  }))).status, 415);
});
