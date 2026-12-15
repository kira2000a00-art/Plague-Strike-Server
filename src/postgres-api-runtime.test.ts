import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresApiRuntime } from "./postgres-api-runtime.js";

const secret = "a-secret-value-that-is-at-least-thirty-two-characters";
function config() {
  return {
    pool: {} as Pool,
    publicOrigin: "https://api.example",
    allowedOrigins: ["https://game.example"],
    steamPublisherApiKey: "steam-publisher-api-key-at-least-20",
    steamAppId: 480,
    sessionBindingPepper: secret,
    csrfSecret: secret,
    steamRateLimitPepper: secret,
    sessionRateLimitPepper: secret,
    accountLinkRateLimitPepper: secret,
    getTrustedClientKey: () => "test-client",
  };
}

test("PostgreSQL runtime composes all routes and can start its Node listener", async () => {
  const runtime = createPostgresApiRuntime(config());
  runtime.server.listen(0, "127.0.0.1");
  await once(runtime.server, "listening");
  const address = runtime.server.address();
  assert.ok(address && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health/live`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
    assert.equal(typeof runtime.services.sessions.issue, "function");
    assert.equal(typeof runtime.services.steamAuth.authenticate, "function");
    assert.equal(typeof runtime.services.accountLinking.start, "function");
  } finally {
    runtime.server.close();
    await once(runtime.server, "close");
  }
});

test("runtime rejects missing production secrets and non-HTTPS origins", () => {
  assert.throws(() => createPostgresApiRuntime({ ...config(), csrfSecret: "short" }));
  assert.throws(() => createPostgresApiRuntime({ ...config(), publicOrigin: "http://api.example" }));
});
