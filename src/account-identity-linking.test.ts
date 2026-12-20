import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  AccountLinkProofError,
  createAccountIdentityLinkingService,
  type AccountIdentityLinkStore,
} from "./account-identity-linking.js";

const accountId = "psz-account-1";
const sessionBindingHash = "a".repeat(64);
const challengeId = "123e4567-e89b-42d3-a456-426614174000";

function createHarness(result: { status: "verified"; providerSubject: string } | { status: "invalid" } =
  { status: "verified", providerSubject: "76561198000000000" }) {
  const calls: unknown[] = [];
  const store: AccountIdentityLinkStore = {
    async createChallenge(challenge) { calls.push({ type: "create", challenge }); },
    async completeLink(input) { calls.push({ type: "complete", input }); return { status: "linked" }; },
  };
  const verifier = {
    provider: "steam" as const,
    async verifyProof(_proof: string, context?: { ticketIdentity?: string }) {
      calls.push({ type: "verify", context });
      return result;
    },
  };
  return {
    calls,
    service: createAccountIdentityLinkingService({
      store,
      platformVerifiers: { steam: verifier },
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    }),
  };
}

test("start binds a short-lived challenge to the authenticated account and session", async () => {
  const { service, calls } = createHarness();
  const started = await service.start({ accountId, sessionBindingHash, provider: "steam" });
  assert.equal(started.provider, "steam");
  assert.match(started.steamTicketIdentity ?? "", /^psz-link-[0-9a-f-]{36}$/);
  assert.equal(new Date(started.expiresAt).getTime(), Date.parse("2026-01-01T00:05:00.000Z"));
  const created = calls[0] as { type: string; challenge: { accountId: string; sessionBindingHash: string; tokenHash: Buffer } };
  assert.equal(created.type, "create");
  assert.equal(created.challenge.accountId, accountId);
  assert.equal(created.challenge.sessionBindingHash, sessionBindingHash);
  assert.equal(created.challenge.tokenHash.length, 32);
});

test("finish verifies Steam ticket using the challenge-specific identity and passes only verified subject", async () => {
  const { service, calls } = createHarness();
  const token = "A".repeat(43);
  const result = await service.finish({
    accountId, sessionBindingHash, challengeId,
    challengeToken: token, provider: "steam", platformProof: "ab".repeat(32),
  });
  assert.deepEqual(result, { status: "linked" });
  const verified = calls.find((call) => (call as { type: string }).type === "verify") as { context: { ticketIdentity: string } };
  assert.equal(verified.context.ticketIdentity, `psz-link-${challengeId}`);
  const completed = calls.find((call) => (call as { type: string }).type === "complete") as {
    input: { providerSubject: string; tokenHash: Buffer; accountId: string; sessionBindingHash: string };
  };
  assert.equal(completed.input.providerSubject, "76561198000000000");
  assert.deepEqual(completed.input.tokenHash, createHash("sha256").update(token).digest());
  assert.equal(completed.input.accountId, accountId);
  assert.equal(completed.input.sessionBindingHash, sessionBindingHash);
});

test("unverified platform proof never reaches the link store", async () => {
  const { service, calls } = createHarness({ status: "invalid" });
  await assert.rejects(() => service.finish({
    accountId, sessionBindingHash, challengeId,
    challengeToken: "A".repeat(43), provider: "steam", platformProof: "ab".repeat(32),
  }));
  assert.equal(calls.some((call) => (call as { type: string }).type === "complete"), false);
});

test("rejects client-selected identity/account fields through the strict service input contract", async () => {
  const { service, calls } = createHarness();
  await assert.rejects(() => service.start({
    accountId: "../attacker", sessionBindingHash, provider: "steam",
  }));
  assert.equal(calls.length, 0);
});

test("rejects malformed completion proof before provider verification", async () => {
  const { service, calls } = createHarness();
  await assert.rejects(() => service.finish({
    accountId, sessionBindingHash, challengeId,
    challengeToken: "short", provider: "steam", platformProof: "bad",
  }));
  assert.equal(calls.length, 0);
});


test("Apple and Google are supported by the account-linking provider contract without changing Steam admission proofs", async () => {
  for (const provider of ["apple", "google"] as const) {
    let linkedProvider: string | undefined;
    let verifiedNonce: string | undefined;
    const store: AccountIdentityLinkStore = {
      async createChallenge(challenge) {
        assert.equal(challenge.provider, provider);
      },
      async completeLink(input) {
        linkedProvider = input.provider;
        return { status: "linked" };
      },
    };
    const verifier = {
      provider,
      async verifyProof(_proof: string, context?: { nonce?: string }) {
        verifiedNonce = context?.nonce;
        return { status: "verified" as const, providerSubject: provider + "-subject-123" };
      },
    };
    const service = createAccountIdentityLinkingService({
      store,
      platformVerifiers: { [provider]: verifier },
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const started = await service.start({ accountId, sessionBindingHash, provider });
    assert.equal(started.provider, provider);
    assert.equal(started.steamTicketIdentity, null);
    if (provider === "apple") {
      // AuthenticationServices hashes the nonce supplied by the app.
      assert.equal(started.providerNonce, started.challengeToken);
    } else {
      // Google Credential Manager places the supplied nonce in the token verbatim.
      assert.equal(started.providerNonce,
        createHash("sha256").update(started.challengeToken, "utf8").digest("base64url"));
    }
    const completed = await service.finish({
      accountId,
      sessionBindingHash,
      challengeId: started.challengeId,
      challengeToken: started.challengeToken,
      provider,
      platformProof: "signed-provider-id-token",
    });
    assert.deepEqual(completed, { status: "linked" });
    assert.equal(linkedProvider, provider);
    assert.equal(verifiedNonce,
      createHash("sha256").update(started.challengeToken, "utf8").digest("base64url"));
  }
});


test("unlink requires a fresh provider proof and passes only the verified subject to the atomic store", async () => {
  for (const provider of ["steam", "apple", "google"] as const) {
    let saved: unknown;
    let verifiedContext: { ticketIdentity?: string; nonce?: string } | undefined;
    const store: AccountIdentityLinkStore = {
      async createChallenge() {},
      async completeLink() { return { status: "linked" }; },
      async createUnlinkChallenge(challenge) { saved = challenge; },
      async completeUnlink(input) {
        assert.equal(input.provider, provider);
        assert.deepEqual(input.usableLoginProviders, [provider]);
        assert.equal(input.providerSubject, provider + "-verified-subject");
        assert.equal(input.accountId, accountId);
        assert.equal(input.sessionBindingHash, sessionBindingHash);
        return { status: "unlinked" };
      },
    };
    const verifier = {
      provider,
      async verifyProof(_proof: string, context?: { ticketIdentity?: string; nonce?: string }) {
        verifiedContext = context;
        return { status: "verified" as const, providerSubject: provider + "-verified-subject" };
      },
    };
    const service = createAccountIdentityLinkingService({
      store,
      platformVerifiers: {
        [provider]: verifier,
        ...(provider === "steam" ? {
          eos: {
            provider: "eos" as const,
            async verifyProof() { return { status: "verified" as const, providerSubject: "legacy-eos" }; },
          },
        } : {}),
      },
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const started = await service.startUnlink({ accountId, sessionBindingHash, provider });
    assert.equal(started.provider, provider);
    assert.equal((saved as { provider: string }).provider, provider);
    const result = await service.finishUnlink({
      accountId, sessionBindingHash, challengeId: started.challengeId,
      challengeToken: started.challengeToken, provider, platformProof: "fresh-provider-proof",
    });
    assert.deepEqual(result, { status: "unlinked" });
    if (provider === "steam") {
      assert.deepEqual(verifiedContext, { ticketIdentity: "psz-unlink-" + started.challengeId });
    } else {
      assert.deepEqual(verifiedContext, {
        nonce: createHash("sha256").update(started.challengeToken, "utf8").digest("base64url"),
      });
    }
  }
});


test("link and unlink distinguish invalid provider proof from verifier outage", async () => {
  for (const reason of ["invalid", "unavailable"] as const) {
    const store: AccountIdentityLinkStore = {
      async createChallenge() {},
      async completeLink() { return { status: "linked" }; },
      async createUnlinkChallenge() {},
      async completeUnlink() { return { status: "unlinked" }; },
    };
    const service = createAccountIdentityLinkingService({
      store,
      platformVerifiers: {
        steam: {
          provider: "steam",
          async verifyProof() {
            return reason === "invalid"
              ? { status: "invalid" as const }
              : { status: "unavailable" as const };
          },
        },
      },
    });
    const linkChallenge = await service.start({ accountId, sessionBindingHash, provider: "steam" });
    await assert.rejects(
      service.finish({
        accountId, sessionBindingHash, challengeId: linkChallenge.challengeId,
        challengeToken: linkChallenge.challengeToken, provider: "steam", platformProof: "proof",
      }),
      error => error instanceof AccountLinkProofError && error.reason === reason,
    );

    const unlinkChallenge = await service.startUnlink({ accountId, sessionBindingHash, provider: "steam" });
    await assert.rejects(
      service.finishUnlink({
        accountId, sessionBindingHash, challengeId: unlinkChallenge.challengeId,
        challengeToken: unlinkChallenge.challengeToken, provider: "steam", platformProof: "proof",
      }),
      error => error instanceof AccountLinkProofError && error.reason === reason,
    );
  }
});
