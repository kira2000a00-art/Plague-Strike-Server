import assert from "node:assert/strict";
import test from "node:test";
import type { AdmissionGrantClaims } from "./admission.js";
import { createDedicatedServerAdmissionHttpHandler } from "./dedicated-server-admission-http-handler.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credential = "pszproc_" + "A".repeat(43);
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
  server_process_generation: 1,
  reservation_id: "reservation-1001",
  identity_provider: "steam",
  identity_subject: "76561198000000001",
  protocol_version: 1,
};

function setup(expectedServerId = serverId, activeGeneration = 1) {
  let consumed = false;
  let nonceCounter = 0;
  const registry = {
    async authenticateAdmissionCredential(id: string, token: string) {
      return id === expectedServerId && token === credential ? activeGeneration : null;
    },
  };
  const nonceStore = { async claim() { return true; } };
  const store = {
    async consumeGrant(command: unknown) {
      assert.deepEqual(command, {
        grantId: claims.jti,
        accountId: claims.sub,
        matchId: claims.match_id,
        serverInstanceId: claims.server_instance_id,
        serverProcessGeneration: claims.server_process_generation,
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
    registry,
    nonceStore,
    verifier,
    store,
    policy: {
      issuer: claims.iss,
      audience: claims.aud,
      maxGrantLifetimeSeconds: 300,
      clockSkewSeconds: 5,
    },
  });
  async function request(token = "signed-admission-grant", options: {
    serverInstanceId?: string;
    includeAuth?: boolean;
    origin?: string;
    body?: string;
  } = {}) {
    const path = "/internal/admission/redeem";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = "nonce-" + String(++nonceCounter).padStart(24, "0");
    const headers = new Headers({ "content-type": "application/json" });
    if (options.includeAuth !== false) {
      headers.set("x-psz-server-instance-id", options.serverInstanceId ?? expectedServerId);
      headers.set("x-psz-process-credential", credential);
      headers.set("x-psz-process-timestamp", timestamp);
      headers.set("x-psz-process-nonce", nonce);
    }
    if (options.origin) headers.set("origin", options.origin);
    return handler(new Request("https://api.example" + path, {
      method: "POST",
      headers,
      body: options.body ?? JSON.stringify({ token }),
    }));
  }
  return { handler, request };
}

test("dedicated server redeems a valid grant exactly once with its process credential", async () => {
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

test("a grant from an old process generation is rejected", async () => {
  const { request } = setup(serverId, 2);
  const response = await request();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "ADMISSION_STALE_PROCESS" });
});

test("dedicated server identity must match the server bound into the signed grant", async () => {
  const otherServerId = "20000000-0000-4000-8000-000000000002";
  const { request } = setup(otherServerId);
  const response = await request("signed-admission-grant", { serverInstanceId: otherServerId });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "ADMISSION_WRONG_SERVER" });
});

test("dedicated server endpoint rejects browser origins and missing process authentication", async () => {
  const { handler, request } = setup();
  const base = "https://api.example/internal/admission/redeem";
  assert.equal((await handler(new Request(base, { method: "GET" }))).status, 405);
  const originResponse = await request("signed-admission-grant", { origin: "https://game.example" });
  assert.equal(originResponse.status, 403);
  const missingAuth = await request("signed-admission-grant", { includeAuth: false });
  assert.equal(missingAuth.status, 401);
});

test("dedicated server endpoint rejects malformed payloads and invalid grants", async () => {
  const { request } = setup();
  const invalid = await request("invalid-token");
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), { error: "ADMISSION_REJECTED" });

  const malformed = await request("signed-admission-grant", {
    body: JSON.stringify({ token: "signed-admission-grant", accountId: claims.sub }),
  });
  assert.equal(malformed.status, 400);
});
