import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createInventoryCommandHttpServer } from "./inventory-command-http-server.js";
import { createPlayerInventoryCommandGateway } from "./player-inventory-command-gateway.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "./service-request-auth.js";

const secret = "inventory-http-worker-test-secret-at-least-32-bytes";
const path = "/internal/inventory/commands";

async function withServer(run: (origin: string, signer: ReturnType<typeof createServiceRequestSigner>) => Promise<void>) {
  const signer = createServiceRequestSigner({
    keyId: "mission-worker-v1",
    secret,
    now: () => 1_800_000_000,
    createNonce: (() => { let value = 0; return () => "inventory-http-nonce-" + String(++value).padStart(8, "0"); })(),
  });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "mission-worker-v1": {
        secret,
        principalId: "mission-reward-worker",
        permissions: ["inventory:command", "inventory:grant:reward"],
      },
    },
    nonceStore: (() => {
      const seen = new Set<string>();
      return { async claim(principalId: string, nonce: string) {
        const key = principalId + ":" + nonce;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      } };
    })(),
    now: () => 1_800_000_000,
  });
  const gateway = createPlayerInventoryCommandGateway({
    authenticator,
    principalPolicies: {
      "mission-reward-worker": {
        actorKind: "system", grantOrigins: ["reward"], canRevoke: false,
      },
    },
    store: {
      async grant(input) {
        return { status: "granted", itemInstanceId: "123e4567-e89b-42d3-a456-426614174000" };
      },
      async revoke() { throw new Error("revoke is not enabled for this worker"); },
    },
  });
  const server = createInventoryCommandHttpServer({ gateway });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await run("http://127.0.0.1:" + address.port, signer);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function body() {
  return JSON.stringify({
    operation: "grant",
    idempotencyKey: "mission:fixture:account-1",
    accountId: "account-1",
    cosmeticId: "outfit_alpha",
    origin: "reward",
    reasonCode: "mission_reward",
  });
}

function signedHeaders(signer: ReturnType<typeof createServiceRequestSigner>, method: string, target: string, payload: string) {
  const signed = signer.sign({ method, path: target, body: payload });
  return {
    "content-type": "application/json",
    "x-psz-service-key-id": signed.keyId,
    "x-psz-service-timestamp": signed.timestamp,
    "x-psz-service-nonce": signed.nonce,
    "x-psz-service-signature": signed.signature,
  };
}

test("accepts a signed internal grant and rejects replay of the same nonce", async () => {
  await withServer(async (origin, signer) => {
    const payload = body();
    const headers = signedHeaders(signer, "POST", path, payload);
    const first = await fetch(origin + path, { method: "POST", headers, body: payload });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
      status: "granted",
      itemInstanceId: "123e4567-e89b-42d3-a456-426614174000",
    });
    const replay = await fetch(origin + path, { method: "POST", headers, body: payload });
    assert.equal(replay.status, 409);
    assert.deepEqual(await replay.json(), { error: "REPLAYED" });
  });
});

test("rejects unsigned, wrong-method and wrong-path requests before mutation", async () => {
  await withServer(async (origin, signer) => {
    const payload = body();
    const unsigned = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
    assert.equal(unsigned.status, 400);
    const get = await fetch(origin + path);
    assert.equal(get.status, 405);
    const target = path + "?unexpected=1";
    const wrongPath = await fetch(origin + target, {
      method: "POST", headers: signedHeaders(signer, "POST", target, payload), body: payload,
    });
    assert.equal(wrongPath.status, 404);
  });
});

test("rejects oversized command bodies before authentication", async () => {
  await withServer(async (origin, signer) => {
    const payload = "x".repeat(8193);
    const response = await fetch(origin + path, {
      method: "POST",
      headers: signedHeaders(signer, "POST", path, payload),
      body: payload,
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "BODY_TOO_LARGE" });
  });
});

test("rejects a signed request with an invalid HMAC", async () => {
  await withServer(async (origin, signer) => {
    const payload = body();
    const headers = signedHeaders(signer, "POST", path, payload);
    headers["x-psz-service-signature"] = "0".repeat(64);
    const response = await fetch(origin + path, { method: "POST", headers, body: payload });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID" });
  });
});
