import assert from "node:assert/strict";
import test from "node:test";
import {
  createServiceRequestAuthenticator,
  createServiceRequestSigner,
} from "./service-request-auth.js";

const SECRET = "test-only-service-secret-with-at-least-32-bytes";
const NOW = 1_800_000_000;

function makeStore() {
  const claimed = new Set<string>();
  return {
    claimed,
    async claim(principalId: string, nonce: string) {
      const key = principalId + ":" + nonce;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
  };
}

function setup() {
  let nonceCounter = 0;
  const store = makeStore();
  const signer = createServiceRequestSigner({
    keyId: "matchmaker-v1",
    secret: SECRET,
    now: () => NOW,
    createNonce: () => "nonce-for-test-value-" + String(++nonceCounter).padStart(2, "0"),
  });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "matchmaker-v1": {
        secret: SECRET,
        principalId: "matchmaking-service",
        permissions: ["reservation:issue"],
      },
      "read-only-v1": {
        secret: "another-test-secret-with-at-least-32-bytes",
        principalId: "directory-service",
        permissions: ["directory:read"],
      },
    },
    nonceStore: store,
    clockSkewSeconds: 30,
    now: () => NOW,
  });
  return { store, signer, authenticator };
}

test("authenticates a correctly signed matchmaking request", async () => {
  const { signer, authenticator } = setup();
  const request = { method: "POST", path: "/internal/reservations", body: '{"accountId":"a1"}' };
  const headers = signer.sign(request);
  assert.deepEqual(
    await authenticator.authenticate({ ...request, headers }, "reservation:issue"),
    { status: "authenticated", principal: { id: "matchmaking-service", permissions: ["reservation:issue"] } },
  );
});

test("rejects a body modified after request signing", async () => {
  const { signer, authenticator } = setup();
  const request = { method: "POST", path: "/internal/reservations", body: '{"accountId":"a1"}' };
  const headers = signer.sign(request);
  assert.deepEqual(
    await authenticator.authenticate({ ...request, body: '{"accountId":"attacker"}', headers }, "reservation:issue"),
    { status: "invalid" },
  );
});

test("rejects a request replayed with the same nonce", async () => {
  const { signer, authenticator } = setup();
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  const headers = signer.sign(request);
  assert.equal((await authenticator.authenticate({ ...request, headers }, "reservation:issue")).status, "authenticated");
  assert.deepEqual(await authenticator.authenticate({ ...request, headers }, "reservation:issue"), { status: "replayed" });
});

test("does not consume a nonce for an invalid signature", async () => {
  const { signer, authenticator } = setup();
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  const headers = signer.sign(request);
  const badHeaders = { ...headers, signature: "0".repeat(64) };
  assert.deepEqual(await authenticator.authenticate({ ...request, headers: badHeaders }, "reservation:issue"), { status: "invalid" });
  assert.equal((await authenticator.authenticate({ ...request, headers }, "reservation:issue")).status, "authenticated");
});

test("rejects a valid signature from a principal without reservation permission", async () => {
  const { authenticator } = setup();
  const signer = createServiceRequestSigner({
    keyId: "read-only-v1",
    secret: "another-test-secret-with-at-least-32-bytes",
    now: () => NOW,
    createNonce: () => "nonce-read-only-service-000001",
  });
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  const headers = signer.sign(request);
  assert.deepEqual(await authenticator.authenticate({ ...request, headers }, "reservation:issue"), { status: "forbidden" });
});

test("rejects requests outside the allowed timestamp window", async () => {
  const { authenticator } = setup();
  const signer = createServiceRequestSigner({
    keyId: "matchmaker-v1",
    secret: SECRET,
    now: () => NOW - 31,
    createNonce: () => "nonce-expired-service-request-0001",
  });
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  const headers = signer.sign(request);
  assert.deepEqual(await authenticator.authenticate({ ...request, headers }, "reservation:issue"), { status: "expired" });
});

test("signature binds the HTTP method and exact request target", async () => {
  const { signer, authenticator } = setup();
  const request = { method: "POST", path: "/internal/reservations?region=eu", body: "{}" };
  const headers = signer.sign(request);
  assert.deepEqual(
    await authenticator.authenticate({ ...request, path: "/internal/reservations?region=us", headers }, "reservation:issue"),
    { status: "invalid" },
  );
  assert.deepEqual(
    await authenticator.authenticate({ ...request, method: "PUT", headers }, "reservation:issue"),
    { status: "invalid" },
  );
});

test("fails closed when the shared nonce store is unavailable", async () => {
  const signer = createServiceRequestSigner({
    keyId: "matchmaker-v1",
    secret: SECRET,
    now: () => NOW,
    createNonce: () => "nonce-store-down-service-000001",
  });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "matchmaker-v1": { secret: SECRET, principalId: "matchmaking-service", permissions: ["reservation:issue"] },
    },
    nonceStore: { async claim() { throw new Error("database unavailable"); } },
    now: () => NOW,
  });
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  const headers = signer.sign(request);
  assert.deepEqual(await authenticator.authenticate({ ...request, headers }, "reservation:issue"), { status: "unavailable" });
});
