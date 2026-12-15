import assert from "node:assert/strict";
import test from "node:test";
import { createTrustedReservationCommandResolver } from "./trusted-reservation-command.js";

const principal = { id: "matchmaking-service", permissions: ["reservation:issue"] };
const allocation = {
  allocationRequestId: "allocation-1",
  matchId: "match-1",
  serverInstanceId: "PS-10003",
  serverProcessGeneration: 1,
};

function setup() {
  const calls: string[] = [];
  const resolver = createTrustedReservationCommandResolver({
    platformVerifiers: {
      steam: {
        provider: "steam",
        async verifyProof(proof) {
          calls.push("verify:" + proof);
          return { status: "verified", providerSubject: "76561198000000001" };
        },
      },
      eos: {
        provider: "eos",
        async verifyProof(proof) {
          calls.push("verify-eos:" + proof);
          return { status: "verified", providerSubject: "eos-product-user-123" };
        },
      },
    },
    accounts: {
      async findAccount(provider, subject) {
        calls.push("account:" + provider + ":" + subject);
        return "psz-account-1001";
      },
    },
    allocations: {
      async findActiveAllocation(accountId) {
        calls.push("allocation:" + accountId);
        return allocation;
      },
    },
  });
  return { calls, resolver };
}

test("derives player identity from verified Steam proof and allocation from backend state", async () => {
  const { calls, resolver } = setup();
  const result = await resolver(principal, JSON.stringify({
    provider: "steam",
    platformProof: "steam-ticket-not-a-real-ticket",
  }));
  assert.deepEqual(result, {
    identity: {
      accountId: "psz-account-1001",
      provider: "steam",
      providerSubject: "76561198000000001",
    },
    allocation,
  });
  assert.deepEqual(calls, [
    "verify:steam-ticket-not-a-real-ticket",
    "account:steam:76561198000000001",
    "allocation:psz-account-1001",
  ]);
});

test("supports a separate EOS verifier and uses only its verified subject", async () => {
  const { calls, resolver } = setup();
  const result = await resolver(principal, JSON.stringify({
    provider: "eos",
    platformProof: "opaque-eos-proof",
  }));
  assert.equal(result.identity.provider, "eos");
  assert.equal(result.identity.providerSubject, "eos-product-user-123");
  assert.deepEqual(calls, [
    "verify-eos:opaque-eos-proof",
    "account:eos:eos-product-user-123",
    "allocation:psz-account-1001",
  ]);
});

test("rejects client-supplied account, match, and server identifiers", async () => {
  const { calls, resolver } = setup();
  await assert.rejects(() => resolver(principal, JSON.stringify({
    provider: "steam",
    platformProof: "proof",
    accountId: "attacker-account",
    matchId: "attacker-match",
    serverInstanceId: "attacker-server",
  })));
  assert.deepEqual(calls, []);
});

test("rejects malformed, oversized, and invalid UTF-8 request bodies", async () => {
  const { resolver } = setup();
  await assert.rejects(() => resolver(principal, "{"));
  await assert.rejects(() => resolver(principal, "x".repeat(16 * 1024 + 1)));
  await assert.rejects(() => resolver(principal, new Uint8Array([0xff, 0xfe])));
});

test("does not continue when provider proof is invalid or verifier is unavailable", async () => {
  const invalid = createTrustedReservationCommandResolver({
    platformVerifiers: {
      steam: { provider: "steam", async verifyProof() { return { status: "invalid" }; } },
    },
    accounts: { async findAccount() { throw new Error("must not run"); } },
    allocations: { async findActiveAllocation() { throw new Error("must not run"); } },
  });
  await assert.rejects(() => invalid(principal, JSON.stringify({
    provider: "steam", platformProof: "invalid-proof",
  })));

  const unavailable = createTrustedReservationCommandResolver({
    platformVerifiers: {
      eos: { provider: "eos", async verifyProof() { return { status: "unavailable" }; } },
    },
    accounts: { async findAccount() { throw new Error("must not run"); } },
    allocations: { async findActiveAllocation() { throw new Error("must not run"); } },
  });
  await assert.rejects(() => unavailable(principal, JSON.stringify({
    provider: "eos", platformProof: "proof",
  })));
});

test("requires an existing account link and an active allocation", async () => {
  const noAccount = createTrustedReservationCommandResolver({
    platformVerifiers: {
      steam: { provider: "steam", async verifyProof() {
        return { status: "verified", providerSubject: "76561198000000001" };
      } },
    },
    accounts: { async findAccount() { return null; } },
    allocations: { async findActiveAllocation() { throw new Error("must not run"); } },
  });
  await assert.rejects(() => noAccount(principal, JSON.stringify({
    provider: "steam", platformProof: "proof",
  })));

  const noAllocation = createTrustedReservationCommandResolver({
    platformVerifiers: {
      steam: { provider: "steam", async verifyProof() {
        return { status: "verified", providerSubject: "76561198000000001" };
      } },
    },
    accounts: { async findAccount() { return "psz-account-1001"; } },
    allocations: { async findActiveAllocation() { return null; } },
  });
  await assert.rejects(() => noAllocation(principal, JSON.stringify({
    provider: "steam", platformProof: "proof",
  })));
});

test("rejects a verifier result whose provider subject is not a string", async () => {
  const resolver = createTrustedReservationCommandResolver({
    platformVerifiers: {
      steam: {
        provider: "steam",
        async verifyProof() {
          return { status: "verified", providerSubject: 12345 } as never;
        },
      },
    },
    accounts: { async findAccount() { throw new Error("must not run"); } },
    allocations: { async findActiveAllocation() { throw new Error("must not run"); } },
  });
  await assert.rejects(() => resolver(principal, JSON.stringify({
    provider: "steam", platformProof: "proof",
  })));
});

test("rejects malformed allocation records returned by the trusted store", async () => {
  const resolver = createTrustedReservationCommandResolver({
    platformVerifiers: {
      steam: {
        provider: "steam",
        async verifyProof() {
          return { status: "verified", providerSubject: "76561198000000001" };
        },
      },
    },
    accounts: { async findAccount() { return "psz-account-1001"; } },
    allocations: {
      async findActiveAllocation() {
        return { allocationRequestId: "allocation-1", matchId: "match-1", serverInstanceId: {} } as never;
      },
    },
  });
  await assert.rejects(() => resolver(principal, JSON.stringify({
    provider: "steam", platformProof: "proof",
  })));
});
