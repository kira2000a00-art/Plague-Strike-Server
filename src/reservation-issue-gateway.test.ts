import assert from "node:assert/strict";
import test from "node:test";
import { createReservationIssueGateway } from "./reservation-issue-gateway.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "./service-request-auth.js";

const SECRET = "gateway-test-secret-with-at-least-32-bytes";
const NOW = 1_800_000_000;

function setup() {
  const signer = createServiceRequestSigner({
    keyId: "matchmaker-v1",
    secret: SECRET,
    now: () => NOW,
    createNonce: () => "gateway-test-nonce-value-000001",
  });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "matchmaker-v1": {
        secret: SECRET,
        principalId: "matchmaking-service",
        permissions: ["reservation:issue"],
      },
    },
    nonceStore: { async claim() { return true; } },
    now: () => NOW,
  });
  return { signer, authenticator };
}

const command = {
  identity: {
    accountId: "psz-account-1001",
    provider: "steam" as const,
    providerSubject: "76561198000000001",
  },
  allocation: {
    allocationRequestId: "allocation-req-1",
    matchId: "match-1",
    serverInstanceId: "PS-10003",
    serverProcessGeneration: 1,
  },
};

test("gateway authenticates the backend before resolving identity and issuing a grant", async () => {
  const { signer, authenticator } = setup();
  const calls: string[] = [];
  const gateway = createReservationIssueGateway({
    authenticator,
    async resolveTrustedCommand(principal, body) {
      calls.push("resolve:" + principal.id + ":" + body);
      return command;
    },
    issuer: {
      async issue(identity, allocation) {
        calls.push("issue:" + identity.accountId + ":" + allocation.serverInstanceId);
        return { status: "issued", reservationId: "reservation-1", token: "signed-token", expiresAtSeconds: NOW + 60 };
      },
    },
  });
  const request = { method: "POST", path: "/internal/reservations", body: '{"session":"opaque"}' };
  const result = await gateway.issue({ ...request, headers: signer.sign(request) });
  assert.deepEqual(result, {
    status: "issued",
    reservationId: "reservation-1",
    token: "signed-token",
    expiresAtSeconds: NOW + 60,
  });
  assert.deepEqual(calls, [
    'resolve:matchmaking-service:{"session":"opaque"}',
    "issue:psz-account-1001:PS-10003",
  ]);
});

test("gateway rejects an invalid signature before calling the trusted resolver", async () => {
  const { signer, authenticator } = setup();
  let resolverCalled = false;
  let issuerCalled = false;
  const gateway = createReservationIssueGateway({
    authenticator,
    async resolveTrustedCommand() {
      resolverCalled = true;
      return command;
    },
    issuer: {
      async issue() {
        issuerCalled = true;
        return { status: "allocation_request_conflict" };
      },
    },
  });
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  const headers = signer.sign(request);
  const result = await gateway.issue({
    ...request,
    headers: { ...headers, signature: "0".repeat(64) },
  });
  assert.deepEqual(result, { status: "rejected", reason: "invalid" });
  assert.equal(resolverCalled, false);
  assert.equal(issuerCalled, false);
});

test("gateway fails closed when trusted identity or allocation resolution fails", async () => {
  const { signer, authenticator } = setup();
  const gateway = createReservationIssueGateway({
    authenticator,
    async resolveTrustedCommand() { throw new Error("invalid player session"); },
    issuer: { async issue() { throw new Error("must not run"); } },
  });
  const request = { method: "POST", path: "/internal/reservations", body: "{}" };
  assert.deepEqual(
    await gateway.issue({ ...request, headers: signer.sign(request) }),
    { status: "rejected", reason: "unavailable" },
  );
});
