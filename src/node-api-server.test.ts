import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createNodeApiServer } from "./node-api-server.js";

test("Node HTTP adapter serves the Fetch app using a fixed public HTTPS origin", async () => {
  const server = createNodeApiServer({
    publicOrigin: "https://api.example",
    getTrustedClientKey: (_request, socket) => socket.remoteAddress ?? "local-test",
    handler: async request => new Response(JSON.stringify({
      url: request.url,
      method: request.method,
      trustedKey: request.headers.get("x-psz-runtime-client-key"),
      suppliedKey: request.headers.get("x-client-supplied"),
    }), { headers: { "content-type": "application/json" } }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health/live`, {
      headers: { "x-psz-runtime-client-key": "spoofed", "x-client-supplied": "yes" },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { url: string; trustedKey: string; suppliedKey: string };
    assert.equal(body.url, "https://api.example/health/live");
    assert.notEqual(body.trustedKey, "spoofed");
    assert.equal(body.suppliedKey, "yes");
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Node HTTP adapter rejects insecure public origins and oversized bodies", async () => {
  assert.throws(() => createNodeApiServer({
    publicOrigin: "http://api.example", getTrustedClientKey: () => "client",
    handler: async () => new Response(),
  }));
  const server = createNodeApiServer({
    publicOrigin: "https://api.example", maxBodyBytes: 1024,
    getTrustedClientKey: () => "client", handler: async () => new Response("unexpected"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/upload`, {
      method: "POST", body: "x".repeat(2048),
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "BODY_TOO_LARGE" });
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Node HTTP adapter aborts the Fetch request when the client disconnects", async () => {
  let startedResolve!: () => void;
  let abortedResolve!: () => void;
  const started = new Promise<void>(resolve => { startedResolve = resolve; });
  const aborted = new Promise<void>(resolve => { abortedResolve = resolve; });
  const server = createNodeApiServer({
    publicOrigin: "https://api.example",
    getTrustedClientKey: () => "client",
    handler: async request => {
      startedResolve();
      await new Promise<void>(resolve => {
        request.signal.addEventListener("abort", () => {
          abortedResolve();
          resolve();
        }, { once: true });
      });
      return new Response(null, { status: 499 });
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const controller = new AbortController();
  const pending = fetch(`http://127.0.0.1:${address.port}/long-poll`, { signal: controller.signal });
  try {
    await started;
    controller.abort();
    await assert.rejects(pending);
    await aborted;
  } finally {
    server.close();
    await once(server, "close");
  }
});
