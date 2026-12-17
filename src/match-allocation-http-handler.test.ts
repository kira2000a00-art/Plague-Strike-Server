import assert from "node:assert/strict";
import test from "node:test";
import { createMatchAllocationHttpHandler } from "./match-allocation-http-handler.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "./service-request-auth.js";

const secret = "matchmaker-service-secret-at-least-32-bytes-long";
const pathName = "/internal/matches/allocate";
const command = {
  matchId: "11111111-1111-4111-8111-111111111111",
  leaseToken: "22222222-2222-4222-8222-222222222222",
  region: "europe",
  buildId: "psz-0.1.0",
  accountIds: Array.from({ length: 10 }, (_, index) => `psz-account-${index + 1}`),
  allocationRequestIds: Array.from({ length: 10 }, (_, index) => `allocation-${index + 1}`),
  expiresAtSeconds: 1_900_000_000,
};

function setup(options: { permissions?: string[]; result?: unknown } = {}) {
  const seen = new Set<string>();
  const signer = createServiceRequestSigner({ keyId: "matchmaker-v1", secret });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "matchmaker-v1": {
        secret,
        principalId: "matchmaker",
        permissions: options.permissions ?? ["match:allocate"],
      },
    },
    nonceStore: {
      async claim(principalId, nonce) {
        const key = principalId + ":" + nonce;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
    },
  });
  const received: unknown[] = [];
  const handler = createMatchAllocationHttpHandler({
    authenticator,
    store: {
      async allocateMatch(value) {
        received.push(value);
        return (options.result ?? {
          status: "allocated",
          serverInstanceId: "10000000-0000-4000-8000-000000000001",
          allocations: command.accountIds.map((accountId, index) => ({
            accountId,
            allocationRequestId: command.allocationRequestIds[index],
          })),
        }) as never;
      },
    },
  });
  function signedRequest(body: string, headersOverride?: Record<string, string>) {
    const signed = signer.sign({ method: "POST", path: pathName, body });
    return new Request("https://api.example" + pathName, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-psz-service-key-id": signed.keyId,
        "x-psz-service-timestamp": signed.timestamp,
        "x-psz-service-nonce": signed.nonce,
        "x-psz-service-signature": signed.signature,
        ...headersOverride,
      },
      body,
    });
  }
  return { handler, signedRequest, received, signer, secret };
}

test("authenticated matchmaker atomically allocates a pre-formed roster", async () => {
  const { handler, signedRequest, received } = setup();
  const response = await handler(signedRequest(JSON.stringify(command)));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "allocated",
    serverInstanceId: "10000000-0000-4000-8000-000000000001",
    allocations: command.accountIds.map((accountId, index) => ({
      accountId, allocationRequestId: command.allocationRequestIds[index],
    })),
  });
  assert.deepEqual(received, [command]);
});

test("match allocation requires the dedicated service permission", async () => {
  const { handler, signedRequest } = setup({ permissions: ["reservation:issue"] });
  const response = await handler(signedRequest(JSON.stringify(command)));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "SERVICE_PERMISSION_DENIED" });
});

test("match allocation request nonce cannot be replayed", async () => {
  const { handler, signer, secret } = setup();
  const body = JSON.stringify(command);
  const signed = signer.sign({ method: "POST", path: pathName, body });
  const makeRequest = () => new Request("https://api.example" + pathName, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-psz-service-key-id": signed.keyId,
      "x-psz-service-timestamp": signed.timestamp,
      "x-psz-service-nonce": signed.nonce,
      "x-psz-service-signature": signed.signature,
    },
    body,
  });
  assert.equal((await handler(makeRequest())).status, 200);
  const replay = await handler(makeRequest());
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { error: "SERVICE_REQUEST_REPLAYED" });
  assert.equal(secret.length >= 32, true);
});

test("match allocation rejects browser origins and malformed or extra request fields", async () => {
  const { handler, signedRequest } = setup();
  const browser = await handler(signedRequest(JSON.stringify(command), { origin: "https://game.example" }));
  assert.equal(browser.status, 403);

  const malformed = await handler(signedRequest(JSON.stringify({ ...command, serverInstanceId: "client-controlled" })));
  assert.equal(malformed.status, 400);

  const duplicate = await handler(signedRequest(JSON.stringify({
    ...command,
    accountIds: ["psz-account-1", "psz-account-1"],
  })));
  assert.equal(duplicate.status, 400);
});

test("match allocation rejects incomplete or oversized rosters before store access", async () => {
  for (const accountIds of [
    command.accountIds.slice(0, 9),
    [...command.accountIds, "psz-account-11"],
  ]) {
    const { handler, signedRequest, received } = setup();
    const response = await handler(signedRequest(JSON.stringify({
      ...command,
      accountIds,
      allocationRequestIds: command.allocationRequestIds.slice(0, accountIds.length),
    })));
    assert.equal(response.status, 400);
    assert.deepEqual(received, []);
  }
});

test("match allocation reports no capacity and conflicts without exposing internal errors", async () => {
  const noCapacity = setup({ result: { status: "no_server_capacity" } });
  const response = await noCapacity.handler(noCapacity.signedRequest(JSON.stringify(command)));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "NO_SERVER_CAPACITY" });

  const conflict = setup({ result: { status: "allocation_conflict" } });
  const conflictResponse = await conflict.handler(conflict.signedRequest(JSON.stringify(command)));
  assert.equal(conflictResponse.status, 409);
  assert.deepEqual(await conflictResponse.json(), { error: "ALLOCATION_CONFLICT" });
});
