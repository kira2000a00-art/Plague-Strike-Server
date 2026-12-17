import assert from "node:assert/strict";
import test from "node:test";
import { createPlayerInventoryCommandGateway } from "./player-inventory-command-gateway.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "./service-request-auth.js";

const secret = "inventory-gateway-test-secret-at-least-32-bytes";
function setup() {
  let n = 0;
  const signer = createServiceRequestSigner({ keyId: "worker-v1", secret, now: () => 1_800_000_000,
    createNonce: () => "inventory-test-nonce-" + String(++n).padStart(8, "0") });
  const authenticator = createServiceRequestAuthenticator({
    keys: {
      "worker-v1": { secret, principalId: "mission-worker",
        permissions: ["inventory:command", "inventory:grant:reward", "inventory:grant:case", "inventory:revoke"] },
      "reader-v1": { secret: "inventory-reader-secret-at-least-32-bytes",
        principalId: "catalog-reader", permissions: ["inventory:command"] },
    },
    nonceStore: { async claim() { return true; } }, now: () => 1_800_000_000,
  });
  return { signer, authenticator };
}
function grantBody(extra: Record<string, unknown> = {}) {
  return JSON.stringify({ operation: "grant", idempotencyKey: "mission:42:account-1",
    accountId: "account-1", cosmeticId: "outfit_alpha", origin: "reward",
    reasonCode: "mission_reward", ...extra });
}

test("grant derives actor metadata from the authenticated service principal", async () => {
  const { signer, authenticator } = setup();
  let received: unknown;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: { "mission-worker": { actorKind: "system",
      grantOrigins: ["reward", "case"], canRevoke: false } },
    store: { async grant(input) { received = input; return { status: "granted", itemInstanceId: "item" }; },
      async revoke() { throw new Error("unexpected"); } },
  });
  const body = grantBody();
  const req = { method: "POST", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...req, headers: signer.sign(req) }),
    { status: "completed", result: { status: "granted", itemInstanceId: "item" } });
  assert.deepEqual(received, { idempotencyKey: "mission:42:account-1", accountId: "account-1",
    cosmeticId: "outfit_alpha", origin: "reward", actorKind: "system",
    actorId: "mission-worker", reasonCode: "mission_reward" });
});

test("grant origin requires both principal permission and local policy", async () => {
  const { signer, authenticator } = setup();
  let called = false;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: { "mission-worker": { actorKind: "system",
      grantOrigins: ["reward"], canRevoke: false } },
    store: { async grant() { called = true; return { status: "conflict" }; },
      async revoke() { called = true; return { status: "conflict" }; } },
  });
  const body = grantBody({ origin: "compensation" });
  const req = { method: "POST", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...req, headers: signer.sign(req) }),
    { status: "rejected", reason: "forbidden" });
  assert.equal(called, false);
});

test("purchase grants are rejected until verified commerce integration exists", async () => {
  const { signer, authenticator } = setup();
  let called = false;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: { "mission-worker": { actorKind: "system",
      grantOrigins: ["reward", "case"], canRevoke: false } },
    store: { async grant() { called = true; return { status: "conflict" }; },
      async revoke() { called = true; return { status: "conflict" }; } },
  });
  const body = grantBody({ origin: "purchase" });
  const req = { method: "POST", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...req, headers: signer.sign(req) }),
    { status: "rejected", reason: "invalid" });
  assert.equal(called, false);
});

test("caller cannot inject actor fields or additional properties", async () => {
  const { signer, authenticator } = setup();
  let called = false;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: { "mission-worker": { actorKind: "system",
      grantOrigins: ["reward"], canRevoke: false } },
    store: { async grant() { called = true; return { status: "conflict" }; },
      async revoke() { called = true; return { status: "conflict" }; } },
  });
  const body = grantBody({ actorKind: "admin", actorId: "attacker" });
  const req = { method: "POST", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...req, headers: signer.sign(req) }),
    { status: "rejected", reason: "invalid" });
  assert.equal(called, false);
});

test("invalid signature never reaches inventory store", async () => {
  const { signer, authenticator } = setup();
  let called = false;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: { "mission-worker": { actorKind: "system",
      grantOrigins: ["reward"], canRevoke: false } },
    store: { async grant() { called = true; return { status: "conflict" }; },
      async revoke() { called = true; return { status: "conflict" }; } },
  });
  const req = { method: "POST", path: "/internal/inventory/commands", body: "{}" };
  const headers = signer.sign(req);
  assert.deepEqual(await gateway.execute({ ...req, headers: { ...headers, signature: "0".repeat(64) } }),
    { status: "rejected", reason: "invalid" });
  assert.equal(called, false);
});

test("authenticated principal without explicit policy is forbidden", async () => {
  const { signer, authenticator } = setup();
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: {},
    store: { async grant() { throw new Error("must not run"); }, async revoke() { throw new Error("must not run"); } },
  });
  const body = grantBody();
  const req = { method: "POST", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...req, headers: signer.sign(req) }),
    { status: "rejected", reason: "forbidden" });
});

test("gateway accepts only the fixed internal POST command target", async () => {
  const { signer, authenticator } = setup();
  let called = false;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator, principalPolicies: { "mission-worker": { actorKind: "system",
      grantOrigins: ["reward"], canRevoke: false } },
    store: { async grant() { called = true; return { status: "conflict" }; },
      async revoke() { called = true; return { status: "conflict" }; } },
  });
  const body = grantBody();
  const getRequest = { method: "GET", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...getRequest, headers: signer.sign(getRequest) }),
    { status: "rejected", reason: "invalid" });
  const wrongPath = { method: "POST", path: "/internal/inventory/commands?debug=1", body };
  assert.deepEqual(await gateway.execute({ ...wrongPath, headers: signer.sign(wrongPath) }),
    { status: "rejected", reason: "invalid" });
  assert.equal(called, false);
});

test("revoke requires admin policy and revoke permission and derives actor metadata", async () => {
  const { signer, authenticator } = setup();
  let received: unknown;
  const gateway = createPlayerInventoryCommandGateway({
    authenticator,
    principalPolicies: { "mission-worker": { actorKind: "admin",
      grantOrigins: [], canRevoke: true } },
    store: { async grant() { throw new Error("unexpected"); },
      async revoke(input) { received = input; return { status: "revoked", itemInstanceId: input.itemInstanceId }; } },
  });
  const body = JSON.stringify({ operation: "revoke", idempotencyKey: "admin:revoke:item-1",
    accountId: "account-1", itemInstanceId: "123e4567-e89b-42d3-a456-426614174000",
    reasonCode: "support_reversal" });
  const req = { method: "POST", path: "/internal/inventory/commands", body };
  assert.deepEqual(await gateway.execute({ ...req, headers: signer.sign(req) }),
    { status: "completed", result: { status: "revoked", itemInstanceId: "123e4567-e89b-42d3-a456-426614174000" } });
  assert.deepEqual(received, { idempotencyKey: "admin:revoke:item-1", accountId: "account-1",
    itemInstanceId: "123e4567-e89b-42d3-a456-426614174000", actorKind: "admin",
    actorId: "mission-worker", reasonCode: "support_reversal" });
});
