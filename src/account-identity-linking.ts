import { createHash, randomBytes, randomUUID } from "node:crypto";
export class AccountLinkProofError extends Error {
  constructor(readonly reason: "invalid" | "unavailable") {
    super(reason === "invalid" ? "Platform proof is invalid." : "Platform verifier is unavailable.");
    this.name = "AccountLinkProofError";
  }
}

export type AccountLinkProvider = "steam" | "eos" | "apple" | "google";
export type SupportedPlatformProvider = AccountLinkProvider;

export interface AccountLinkProofVerifier {
  readonly provider: AccountLinkProvider;
  verifyProof(proof: string, context?: { ticketIdentity?: string; nonce?: string }): Promise<
    | { status: "verified"; providerSubject: string }
    | { status: "invalid" }
    | { status: "unavailable" }
  >;
}

function isAccountLinkProvider(value: unknown): value is AccountLinkProvider {
  return value === "steam" || value === "eos" || value === "apple" || value === "google";
}

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SESSION_BINDING_PATTERN = /^[a-f0-9]{64}$/;
const PROOF_MAX_LENGTH = 12 * 1024;

export interface AccountLinkChallenge {
  challengeId: string;
  tokenHash: Buffer;
  accountId: string;
  sessionBindingHash: string;
  provider: AccountLinkProvider;
  expiresAt: Date;
}

export type CompleteAccountLinkResult =
  | { status: "linked" }
  | { status: "challenge_invalid" }
  | { status: "identity_conflict" };

export interface AccountIdentityLinkStore {
  listLinkedIdentities?(accountId: string): Promise<Array<{ provider: AccountLinkProvider; linkedAt: string }>>;
  createChallenge(challenge: AccountLinkChallenge): Promise<void>;
  completeLink(input: {
    challengeId: string;
    tokenHash: Buffer;
    accountId: string;
    sessionBindingHash: string;
    provider: AccountLinkProvider;
    providerSubject: string;
  }): Promise<CompleteAccountLinkResult>;
  createUnlinkChallenge?(challenge: AccountLinkChallenge): Promise<void>;
  completeUnlink?(input: {
    challengeId: string;
    tokenHash: Buffer;
    accountId: string;
    sessionBindingHash: string;
    provider: AccountLinkProvider;
    providerSubject: string;
    usableLoginProviders: Array<"steam" | "apple" | "google">;
  }): Promise<{ status: "unlinked" | "challenge_invalid" | "identity_missing" | "last_identity" | "steam_inventory_present" }>;
}

export interface StartAccountLinkInput {
  /** Account ID from the already-authenticated PSZ session, never request JSON. */
  accountId: string;
  /** SHA-256 hex digest of a server-authenticated session identifier. */
  sessionBindingHash: string;
  provider: AccountLinkProvider;
}

export interface FinishAccountLinkInput {
  accountId: string;
  sessionBindingHash: string;
  challengeId: string;
  challengeToken: string;
  provider: AccountLinkProvider;
  platformProof: string;
}

export function createAccountIdentityLinkingService(dependencies: {
  store: AccountIdentityLinkStore;
  platformVerifiers: Partial<Record<AccountLinkProvider, AccountLinkProofVerifier>>;
  now?: () => Date;
  challengeLifetimeSeconds?: number;
  tokenBytes?: number;
}) {
  const now = dependencies.now ?? (() => new Date());
  const lifetime = dependencies.challengeLifetimeSeconds ?? 300;
  const tokenBytes = dependencies.tokenBytes ?? 32;
  if (!Number.isSafeInteger(lifetime) || lifetime < 60 || lifetime > 600) {
    throw new TypeError("Challenge lifetime must be from 60 to 600 seconds.");
  }
  if (!Number.isSafeInteger(tokenBytes) || tokenBytes < 32 || tokenBytes > 64) {
    throw new TypeError("Challenge token must contain from 32 to 64 random bytes.");
  }

  return {
    async list(accountId: string) {
      if (!ACCOUNT_PATTERN.test(accountId)) throw new TypeError("Invalid authenticated account ID.");
      if (!dependencies.store.listLinkedIdentities) throw new Error("Identity listing is not configured.");
      return dependencies.store.listLinkedIdentities(accountId);
    },

    async start(input: StartAccountLinkInput) {
      if (!ACCOUNT_PATTERN.test(input.accountId) ||
          !SESSION_BINDING_PATTERN.test(input.sessionBindingHash) ||
          !isAccountLinkProvider(input.provider)) {
        throw new TypeError("Invalid authenticated account-link context.");
      }

      const verifier = dependencies.platformVerifiers[input.provider];
      if (!verifier || verifier.provider !== input.provider) {
        throw new Error("Platform verifier is not configured.");
      }

      const challengeId = randomUUID();
      const challengeToken = randomBytes(tokenBytes).toString("base64url");
      const expiresAt = new Date(now().getTime() + lifetime * 1000);
      await dependencies.store.createChallenge({
        challengeId,
        tokenHash: createHash("sha256").update(challengeToken, "utf8").digest(),
        accountId: input.accountId,
        sessionBindingHash: input.sessionBindingHash,
        provider: input.provider,
        expiresAt,
      });

      // Steam client must pass this exact value to GetAuthTicketForWebApi.
      // The UUID makes the ticket identity unique to this pending challenge.
      return {
        challengeId,
        challengeToken,
        provider: input.provider,
        steamTicketIdentity: input.provider === "steam" ? `psz-link-${challengeId}` : null,
        // Apple AuthenticationServices hashes the nonce supplied by the app
        // before placing it in the ID token. Give Apple the raw challenge token
        // so its signed nonce claim becomes SHA-256(challengeToken). Google
        // Credential Manager uses the supplied nonce verbatim, so give Google
        // the digest that the backend verifies below.
        providerNonce: input.provider === "apple"
          ? challengeToken
          : input.provider === "google"
            ? createHash("sha256").update(challengeToken, "utf8").digest("base64url")
            : null,
        expiresAt: expiresAt.toISOString(),
      };
    },

    async startUnlink(input: StartAccountLinkInput) {
      if (!ACCOUNT_PATTERN.test(input.accountId) ||
          !SESSION_BINDING_PATTERN.test(input.sessionBindingHash) ||
          !isAccountLinkProvider(input.provider)) {
        throw new TypeError("Invalid authenticated account-unlink context.");
      }
      const verifier = dependencies.platformVerifiers[input.provider];
      if (!verifier || verifier.provider !== input.provider) {
        throw new Error("Platform verifier is not configured.");
      }
      if (!dependencies.store.createUnlinkChallenge) throw new Error("Identity unlinking is not configured.");
      const challengeId = randomUUID();
      const challengeToken = randomBytes(tokenBytes).toString("base64url");
      const expiresAt = new Date(now().getTime() + lifetime * 1000);
      await dependencies.store.createUnlinkChallenge({
        challengeId,
        tokenHash: createHash("sha256").update(challengeToken, "utf8").digest(),
        accountId: input.accountId,
        sessionBindingHash: input.sessionBindingHash,
        provider: input.provider,
        expiresAt,
      });
      return {
        challengeId,
        challengeToken,
        provider: input.provider,
        steamTicketIdentity: input.provider === "steam" ? `psz-unlink-${challengeId}` : null,
        providerNonce: input.provider === "apple"
          ? challengeToken
          : input.provider === "google"
            ? createHash("sha256").update(challengeToken, "utf8").digest("base64url")
            : null,
        expiresAt: expiresAt.toISOString(),
      };
    },

    async finishUnlink(input: FinishAccountLinkInput) {
      if (!ACCOUNT_PATTERN.test(input.accountId) ||
          !SESSION_BINDING_PATTERN.test(input.sessionBindingHash) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.challengeId) ||
          typeof input.challengeToken !== "string" ||
          !/^[A-Za-z0-9_-]{43,86}$/.test(input.challengeToken) ||
          typeof input.platformProof !== "string" ||
          input.platformProof.length === 0 || input.platformProof.length > PROOF_MAX_LENGTH ||
          input.platformProof.trim() !== input.platformProof ||
          !isAccountLinkProvider(input.provider)) {
        throw new TypeError("Invalid account-unlink completion request.");
      }
      const verifier = dependencies.platformVerifiers[input.provider];
      if (!verifier || verifier.provider !== input.provider) throw new Error("Platform verifier is not configured.");
      if (!dependencies.store.completeUnlink) throw new Error("Identity unlinking is not configured.");
      const tokenHash = createHash("sha256").update(input.challengeToken, "utf8").digest();
      const proofResult = await verifier.verifyProof(input.platformProof, {
        ...(input.provider === "steam" ? { ticketIdentity: `psz-unlink-${input.challengeId}` } : {}),
        ...(input.provider === "apple" || input.provider === "google"
          ? { nonce: createHash("sha256").update(input.challengeToken, "utf8").digest("base64url") }
          : {}),
      });
      if (proofResult.status === "unavailable") {
        throw new AccountLinkProofError("unavailable");
      }
      if (proofResult.status === "invalid" ||
          typeof proofResult.providerSubject !== "string" ||
          !/^[A-Za-z0-9._:-]{1,256}$/.test(proofResult.providerSubject)) {
        throw new AccountLinkProofError("invalid");
      }
      return dependencies.store.completeUnlink({
        challengeId: input.challengeId,
        tokenHash,
        accountId: input.accountId,
        sessionBindingHash: input.sessionBindingHash,
        provider: input.provider,
        providerSubject: proofResult.providerSubject,
        // Only currently configured, implemented login providers count as
        // recovery paths. Legacy EOS identity rows are not login methods here.
        usableLoginProviders: (["steam", "apple", "google"] as const)
          .filter(provider => Boolean(dependencies.platformVerifiers[provider])),
      });
    },

    async finish(input: FinishAccountLinkInput): Promise<CompleteAccountLinkResult> {
      if (!ACCOUNT_PATTERN.test(input.accountId) ||
          !SESSION_BINDING_PATTERN.test(input.sessionBindingHash) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.challengeId) ||
          typeof input.challengeToken !== "string" ||
          !/^[A-Za-z0-9_-]{43,86}$/.test(input.challengeToken) ||
          typeof input.platformProof !== "string" ||
          input.platformProof.length === 0 || input.platformProof.length > PROOF_MAX_LENGTH ||
          input.platformProof.trim() !== input.platformProof ||
          !isAccountLinkProvider(input.provider)) {
        throw new TypeError("Invalid account-link completion request.");
      }

      const verifier = dependencies.platformVerifiers[input.provider];
      if (!verifier || verifier.provider !== input.provider) {
        throw new Error("Platform verifier is not configured.");
      }

      const tokenHash = createHash("sha256").update(input.challengeToken, "utf8").digest();
      const proofResult = await verifier.verifyProof(input.platformProof, {
        ...(input.provider === "steam" ? { ticketIdentity: `psz-link-${input.challengeId}` } : {}),
        ...(input.provider === "apple" || input.provider === "google"
          ? { nonce: createHash("sha256").update(input.challengeToken, "utf8").digest("base64url") }
          : {}),
      });
      if (proofResult.status === "unavailable") {
        throw new AccountLinkProofError("unavailable");
      }
      if (proofResult.status === "invalid" ||
          typeof proofResult.providerSubject !== "string" ||
          !/^[A-Za-z0-9._:-]{1,256}$/.test(proofResult.providerSubject)) {
        throw new AccountLinkProofError("invalid");
      }

      return dependencies.store.completeLink({
        challengeId: input.challengeId,
        tokenHash,
        accountId: input.accountId,
        sessionBindingHash: input.sessionBindingHash,
        provider: input.provider,
        providerSubject: proofResult.providerSubject,
      });
    },
  };
}

export type AccountIdentityLinkingService = ReturnType<typeof createAccountIdentityLinkingService>;
