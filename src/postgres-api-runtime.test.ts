import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresApiRuntime } from "./postgres-api-runtime.js";

const secret = "a-secret-value-that-is-at-least-thirty-two-characters";
const admissionKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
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
    admissionGrantPrivateKeyPem: admissionKey,
    admissionGrantKeyId: "admission-v1",
    admissionGrantIssuer: "https://api.example",
    admissionGrantAudience: "psz-dedicated-admission",
    admissionGrantLifetimeSeconds: 90,
    admissionProtocolVersion: 1,
    admissionTokenEncryptionKey: new Uint8Array(32).fill(7),
    matchmakerServiceKeyId: "matchmaker-v1",
    matchmakerServiceSecret: secret,
    serverHeartbeatMaxAgeSeconds: 30,
    getTrustedClientKey: () => "test-client",
  };
}

test("PostgreSQL runtime composes all routes and can start its Node listener", async () => {
  const runtime = await createPostgresApiRuntime(config());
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

test("runtime rejects missing production secrets and non-HTTPS origins", async () => {
  await assert.rejects(() => createPostgresApiRuntime({ ...config(), csrfSecret: "short" }));
  await assert.rejects(() => createPostgresApiRuntime({ ...config(), publicOrigin: "http://api.example" }));
});

test("runtime registers the private reservation endpoint and rejects unauthenticated callers", async () => {
  const runtime = await createPostgresApiRuntime(config());
  const response = await runtime.application(new Request("https://api.example/internal/reservations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "steam", platformProof: "aabbcc" }),
  }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "SERVICE_AUTH_REQUIRED" });
});
