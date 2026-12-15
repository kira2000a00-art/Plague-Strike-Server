import assert from "node:assert/strict";
import test from "node:test";
import type { AdmissionGrantClaims } from "./admission.js";
import { createDedicatedServerAdmissionHttpHandler } from "./dedicated-server-admission-http-handler.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "./service-request-auth.js";

const secret = "dedicated-server-test-secret-at-least-32-bytes";
const serverId = "10000000-0000-4000-8000-000000000001";
const claims: AdmissionGrantClaims = {
  iss: "https://api.example",
  aud: "psz-dedicated-admission",
  sub: "psz-account-1001",
  jti: "grant-1001",
  iat: Math.floor(Date.now() / 1000),
  nbf: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 90,
  match_id: "match-1001",
  server_instance_id: serverId,
  reservation_id: "reservation-1001",
  identity_provider: "steam",
  identity_subject: "76561198000000001",
  protocol_version: 1,
};

function setup(expectedServerId = serverId) {
  let consumed = false;
  const signer = createServiceRequestSigner({ keyId: "server-v1", secret });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "server-v1": {
        secret,
        principalId: expectedServerId,
        permissions: ["admission:redeem"],
      },
    },
    nonceStore: { async claim() { return true; } },
  });
  const store = {
    async consumeGrant(command: unknown) {
      assert.deepEqual(command, {
        grantId: claims.jti,
        accountId: claims.sub,
        matchId: claims.match_id,
        serverInstanceId: claims.server_instance_id,
        reservationId: claims.reservation_id,
        grantExpiresAtSeconds: claims.exp,
        nowSeconds: (command as { nowSeconds: number }).nowSeconds,
      });
      if (consumed) return { status: "already_consumed" as const };
      consumed = true;
      return { status: "consumed" as const };
    },
  };
  const verifier = {
    async verify(token: string) {
      return token === "signed-admission-grant"
        ? { status: "verified" as const, payload: claims }
        : { status: "invalid" as const };
    },
  };
  const handler = createDedicatedServerAdmissionHttpHandler({
    authenticator,
    verifier,
    store,
    policy: {
      issuer: claims.iss,
      audience: claims.aud,
      maxGrantLifetimeSeconds: 300,
      clockSkewSeconds: 5,
    },
  });
  async function request(token = "signed-admission-grant") {
    const path = "/internal/admission/redeem";
    const body = JSON.stringify({ token });
    const headers = signer.sign({ method: "POST", path, body });
    return handler(new Request("https://api.example" + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-psz-service-key-id": headers.keyId,
        "x-psz-service-timestamp": headers.timestamp,
        "x-psz-service-nonce": headers.nonce,
        "x-psz-service-signature": headers.signature,
      },
      body,
    }));
  }
  return { handler, request };
}

test("dedicated server redeems a valid grant exactly once", async () => {
  const { request } = setup();
  const first = await request();
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    admitted: true,
    accountId: claims.sub,
    reservationId: claims.reservation_id,
  });
  const replay = await request();
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { error: "ADMISSION_ALREADY_USED" });
});

test("dedicated server identity must match the server bound into the signed grant", async () => {
  const { request } = setup("20000000-0000-4000-8000-000000000002");
  const response = await request();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "ADMISSION_WRONG_SERVER" });
});

test("dedicated server endpoint rejects browser origins and missing service authentication", async () => {
  const { handler } = setup();
  const base = "https://api.example/internal/admission/redeem";
  assert.equal((await handler(new Request(base, { method: "GET" }))).status, 405);
  assert.equal((await handler(new Request(base, {
    method: "POST",
    headers: { origin: "https://game.example", "content-type": "application/json" },
    body: JSON.stringify({ token: "signed-admission-grant" }),
  }))).status, 403);
  assert.equal((await handler(new Request(base, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "signed-admission-grant" }),
  }))).status, 401);
});

test("dedicated server endpoint rejects malformed payloads and invalid grants", async () => {
  const { handler, request } = setup();
  const invalid = await request("invalid-token");
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), { error: "ADMISSION_REJECTED" });

  const path = "/internal/admission/redeem";
  const body = JSON.stringify({ token: "signed-admission-grant", accountId: claims.sub });
  const signer = createServiceRequestSigner({ keyId: "server-v1", secret });
  const headers = signer.sign({ method: "POST", path, body });
  const malformed = await handler(new Request("https://api.example" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-psz-service-key-id": headers.keyId,
      "x-psz-service-timestamp": headers.timestamp,
      "x-psz-service-nonce": headers.nonce,
      "x-psz-service-signature": headers.signature,
    },
    body,
  }));
  assert.equal(malformed.status, 400);
});
