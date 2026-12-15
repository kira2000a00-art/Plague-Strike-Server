import assert from "node:assert/strict";
import test from "node:test";
import { createSteamAuthService } from "./steam-auth-service.js";

const steamId = "76561198000000001";

test("first verified Steam login creates a PSZ account and issues a session", async () => {
  const calls: string[] = [];
  let proposedAccountId = "";
  const service = createSteamAuthService({
    verifier: {
      provider: "steam",
      async verifyProof(proof) {
        calls.push("verify:" + proof);
        return { status: "verified", providerSubject: steamId };
      },
    },
    accounts: {
      async findOrCreateSteamAccount(input) {
        calls.push("account:" + input.steamId);
        proposedAccountId = input.proposedAccountId;
        return { accountId: input.proposedAccountId, created: true };
      },
    },
    sessions: {
      async issue(accountId) {
        calls.push("session:" + accountId);
        return { token: "pszs_" + "a".repeat(43), sessionId: "session-1", expiresAt: "2027-01-01T00:00:00.000Z" };
      },
    },
  });
  const result = await service.authenticate("deadbeef");
  assert.equal(result.status, "authenticated");
  if (result.status !== "authenticated") return;
  assert.equal(result.isNewAccount, true);
  assert.match(proposedAccountId, /^[0-9a-f-]{36}$/);
  assert.equal(result.accountId, proposedAccountId);
  assert.deepEqual(calls.map(x => x.split(":")[0]), ["verify", "account", "session"]);
});

test("subsequent Steam login resolves the same canonical account", async () => {
  let issuedFor = "";
  const service = createSteamAuthService({
    verifier: { provider: "steam", async verifyProof() { return { status: "verified", providerSubject: steamId }; } },
    accounts: { async findOrCreateSteamAccount() { return { accountId: "psz-existing-account", created: false }; } },
    sessions: { async issue(accountId) { issuedFor = accountId; return { token: "pszs_" + "b".repeat(43), sessionId: "s2", expiresAt: "2027-01-01T00:00:00.000Z" }; } },
  });
  const result = await service.authenticate("feedface");
  assert.equal(result.status, "authenticated");
  if (result.status === "authenticated") assert.equal(result.isNewAccount, false);
  assert.equal(issuedFor, "psz-existing-account");
});

test("never trusts a client-supplied SteamID; uses only verified provider subject", async () => {
  let storedSteamId = "";
  const service = createSteamAuthService({
    verifier: { provider: "steam", async verifyProof() { return { status: "verified", providerSubject: steamId }; } },
    accounts: { async findOrCreateSteamAccount(input) { storedSteamId = input.steamId; return { accountId: "account-1", created: true }; } },
    sessions: { async issue() { return { token: "pszs_" + "c".repeat(43), sessionId: "s3", expiresAt: "2027-01-01T00:00:00.000Z" }; } },
  });
  await service.authenticate("attacker-controlled-proof");
  assert.equal(storedSteamId, steamId);
});

test("rejects invalid proof and fails closed on provider outage", async () => {
  const create = (status: "invalid" | "unavailable") => createSteamAuthService({
    verifier: { provider: "steam", async verifyProof() { return { status } as const; } },
    accounts: { async findOrCreateSteamAccount() { throw new Error("must not be called"); } },
    sessions: { async issue() { throw new Error("must not be called"); } },
  });
  assert.deepEqual(await create("invalid").authenticate("aabb"), { status: "invalid_proof" });
  assert.deepEqual(await create("unavailable").authenticate("aabb"), { status: "provider_unavailable" });
});

test("rejects malformed provider subject and verifier for another provider", async () => {
  const malformed = createSteamAuthService({
    verifier: { provider: "steam", async verifyProof() { return { status: "verified", providerSubject: "123" }; } },
    accounts: { async findOrCreateSteamAccount() { throw new Error("must not be called"); } },
    sessions: { async issue() { throw new Error("must not be called"); } },
  });
  assert.deepEqual(await malformed.authenticate("aabb"), { status: "provider_unavailable" });
  assert.throws(() => createSteamAuthService({
    verifier: { provider: "eos", async verifyProof() { return { status: "invalid" }; } },
    accounts: { async findOrCreateSteamAccount() { throw new Error(); } },
    sessions: { async issue() { throw new Error(); } },
  }));
});
