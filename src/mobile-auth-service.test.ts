import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createMobileAuthService } from "./mobile-auth-service.js";

const challengeId = "10000000-0000-4000-8000-000000000001";
const nonce = "n".repeat(43);
const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.signature";

function setup(options: { proofStatus?: "verified" | "invalid" | "unavailable"; consumed?: boolean; provider?: "apple" | "google" } = {}) {
  const provider = options.provider ?? "apple";
  const calls: string[] = [];
  let challengeNonce = "";
  let consumed = options.consumed !== false;
  let sessionAccount = "";
  const service = createMobileAuthService({
    provider,
    verifier: {
      provider,
      async verifyProof(proof, context) {
        calls.push("verify");
        assert.equal(proof, token);
        const expectedNonce = provider === "apple" ? createHash("sha256").update(challengeNonce || nonce).digest("base64url") : (challengeNonce || nonce);
        assert.equal(context?.nonce, expectedNonce);
        if (options.proofStatus === "invalid") return { status: "invalid" };
        if (options.proofStatus === "unavailable") return { status: "unavailable" };
        return { status: "verified", providerSubject: provider + "-subject-1" };
      },
    },
    challenges: {
      async create(provider, value) {
        assert.equal(provider, options.provider ?? "apple");
        challengeNonce = value;
        return { challengeId, provider, nonce: value, expiresAt: "2027-01-01T00:05:00.000Z" };
      },
      async findActive(input) {
        calls.push("find-challenge");
        assert.deepEqual(input, { challengeId, provider });
        return { challengeId, provider, nonce: challengeNonce || nonce, expiresAt: "2027-01-01T00:05:00.000Z" };
      },
      async consume(input) {
        calls.push("consume-challenge");
        assert.deepEqual(input, { challengeId, provider, nonce: challengeNonce || nonce });
        if (consumed) { consumed = false; return true; }
        return false;
      },
    },
    accounts: {
      async findOrCreate(input) {
        calls.push("account");
        assert.equal(input.provider, provider);
        assert.equal(input.providerSubject, provider + "-subject-1");
        return { accountId: "psz-account-1", created: true };
      },
    },
    sessions: {
      async issue(accountId) {
        calls.push("session");
        sessionAccount = accountId;
        return { token: "pszs_" + "a".repeat(43), sessionId: "session-1", expiresAt: "2027-01-01T00:00:00.000Z" };
      },
    },
  });
  return { service, calls, get sessionAccount() { return sessionAccount; } };
}

test("first Apple login creates a canonical PSZ account and issues a session after nonce verification", async () => {
  const h = setup();
  const challenge = await h.service.createChallenge();
  assert.equal(challenge.challengeId, challengeId);
  assert.match(challenge.nonce, /^[A-Za-z0-9_-]{43}$/);
  const result = await h.service.authenticate({ challengeId, idToken: token });
  assert.equal(result.status, "authenticated");
  if (result.status !== "authenticated") return;
  assert.equal(result.isNewAccount, true);
  assert.equal(result.accountId, "psz-account-1");
  assert.equal(h.sessionAccount, "psz-account-1");
  assert.deepEqual(h.calls, ["find-challenge", "verify", "consume-challenge", "account", "session"]);
});

test("invalid ID token does not consume challenge or create an account", async () => {
  const h = setup({ proofStatus: "invalid" });
  assert.deepEqual(await h.service.authenticate({ challengeId, idToken: token }), { status: "invalid_proof" });
  assert.deepEqual(h.calls, ["find-challenge", "verify"]);
});

test("provider outage does not consume challenge or create an account", async () => {
  const h = setup({ proofStatus: "unavailable" });
  assert.deepEqual(await h.service.authenticate({ challengeId, idToken: token }), { status: "provider_unavailable" });
  assert.deepEqual(h.calls, ["find-challenge", "verify"]);
});

test("challenge can be consumed only once and replay cannot issue another session", async () => {
  const h = setup();
  const first = await h.service.authenticate({ challengeId, idToken: token });
  assert.equal(first.status, "authenticated");
  const second = await h.service.authenticate({ challengeId, idToken: token });
  assert.deepEqual(second, { status: "invalid_challenge" });
  assert.equal(h.calls.filter(x => x === "session").length, 1);
});

test("rejects malformed challenge IDs and ID tokens before database access", async () => {
  const h = setup();
  assert.deepEqual(await h.service.authenticate({ challengeId: "bad", idToken: token }), { status: "invalid_request" });
  assert.deepEqual(await h.service.authenticate({ challengeId, idToken: " " }), { status: "invalid_request" });
  assert.deepEqual(h.calls, []);
});


test("Google login verifies the exact unmodified Credential Manager nonce", async () => {
  const h = setup({ provider: "google" });
  const challenge = await h.service.createChallenge();
  assert.match(challenge.nonce, /^[A-Za-z0-9_-]{43}$/);
  const result = await h.service.authenticate({ challengeId, idToken: token });
  assert.equal(result.status, "authenticated");
  assert.equal(h.calls.includes("session"), true);
});
