import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AccountSessionIssuer } from "./steam-auth-service.js";
import type { MobileIdentityProvider } from "./oidc-id-token-verifier.js";

export interface MobileAuthChallengeStore {
  create(provider: MobileIdentityProvider, nonce: string): Promise<{
    challengeId: string; provider: MobileIdentityProvider; nonce: string; expiresAt: string;
  }>;
  findActive(input: { challengeId: string; provider: MobileIdentityProvider }): Promise<{
    challengeId: string; provider: MobileIdentityProvider; nonce: string; expiresAt: string;
  } | null>;
  consume(input: { challengeId: string; provider: MobileIdentityProvider; nonce: string }): Promise<boolean>;
}

export interface OidcAccountStore {
  findOrCreate(input: {
    proposedAccountId: string;
    provider: MobileIdentityProvider;
    providerSubject: string;
  }): Promise<{ accountId: string; created: boolean }>;
}

export interface MobileIdTokenVerifier {
  readonly provider: MobileIdentityProvider;
  verifyProof(proof: string, context?: { nonce?: string }): Promise<
    | { status: "verified"; providerSubject: string }
    | { status: "invalid" }
    | { status: "unavailable" }
  >;
}

export function createMobileAuthService(dependencies: {
  provider: MobileIdentityProvider;
  verifier: MobileIdTokenVerifier;
  challenges: MobileAuthChallengeStore;
  accounts: OidcAccountStore;
  sessions: AccountSessionIssuer;
}) {
  if (dependencies.provider !== "apple" && dependencies.provider !== "google") {
    throw new TypeError("A supported mobile identity provider is required.");
  }
  if (dependencies.verifier.provider !== dependencies.provider) {
    throw new TypeError("Mobile auth verifier provider mismatch.");
  }

  return {
    async createChallenge() {
      const nonce = randomBytes(32).toString("base64url");
      return dependencies.challenges.create(dependencies.provider, nonce);
    },

    async authenticate(input: { challengeId: string; idToken: string }) {
      if (typeof input.challengeId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.challengeId) ||
          typeof input.idToken !== "string" || input.idToken.length < 16 ||
          input.idToken.length > 12 * 1024 || input.idToken.trim() !== input.idToken) {
        return { status: "invalid_request" as const };
      }

      const challenge = await dependencies.challenges.findActive({
        challengeId: input.challengeId,
        provider: dependencies.provider,
      });
      if (!challenge) return { status: "invalid_challenge" as const };

      // Apple AuthenticationServices expects the SHA-256 digest in the
      // authorization request and returns that digest in the signed ID token.
      // Google Credential Manager returns the nonce supplied to setNonce().
      const expectedTokenNonce = dependencies.provider === "apple"
        ? createHash("sha256").update(challenge.nonce, "utf8").digest("base64url")
        : challenge.nonce;
      const verified = await dependencies.verifier.verifyProof(input.idToken, { nonce: expectedTokenNonce });
      if (verified.status === "invalid") return { status: "invalid_proof" as const };
      if (verified.status === "unavailable") return { status: "provider_unavailable" as const };
      if (typeof verified.providerSubject !== "string" ||
          !/^[A-Za-z0-9._:-]{1,256}$/.test(verified.providerSubject)) {
        return { status: "provider_unavailable" as const };
      }

      // Consume only after cryptographic verification. The conditional UPDATE
      // makes concurrent replay attempts mutually exclusive.
      const consumed = await dependencies.challenges.consume({
        challengeId: input.challengeId,
        provider: dependencies.provider,
        nonce: challenge.nonce,
      });
      if (!consumed) return { status: "invalid_challenge" as const };

      const account = await dependencies.accounts.findOrCreate({
        proposedAccountId: randomUUID(),
        provider: dependencies.provider,
        providerSubject: verified.providerSubject,
      });
      const session = await dependencies.sessions.issue(account.accountId);
      return {
        status: "authenticated" as const,
        accountId: account.accountId,
        isNewAccount: account.created,
        provider: dependencies.provider,
        session,
      };
    },
  };
}

export type MobileAuthService = ReturnType<typeof createMobileAuthService>;
