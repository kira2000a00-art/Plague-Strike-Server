import { randomUUID } from "node:crypto";
import type { PlatformIdentityVerifier } from "./trusted-reservation-command.js";

export interface SteamAccountStore {
  /** Atomically returns the existing account or creates one for this verified SteamID. */
  findOrCreateSteamAccount(input: {
    proposedAccountId: string;
    steamId: string;
  }): Promise<{ accountId: string; created: boolean }>;
}

export interface AccountSessionIssuer {
  issue(accountId: string): Promise<{
    token: string;
    sessionId: string;
    expiresAt: string;
  }>;
}

export function createSteamAuthService(dependencies: {
  verifier: PlatformIdentityVerifier;
  accounts: SteamAccountStore;
  sessions: AccountSessionIssuer;
}) {
  if (dependencies.verifier.provider !== "steam") {
    throw new TypeError("Steam authentication requires a Steam identity verifier.");
  }

  async function authenticateVerifiedSteamId(steamId: string) {
    if (typeof steamId !== "string" || !/^\d{17}$/.test(steamId)) {
      return { status: "invalid_proof" as const };
    }
    const account = await dependencies.accounts.findOrCreateSteamAccount({
      proposedAccountId: randomUUID(),
      steamId,
    });
    const session = await dependencies.sessions.issue(account.accountId);
    return {
      status: "authenticated" as const,
      accountId: account.accountId,
      isNewAccount: account.created,
      session,
    };
  }

  return {
    async authenticate(platformProof: string) {
      if (typeof platformProof !== "string" || platformProof.length < 2 ||
          platformProof.length > 12 * 1024 || platformProof.trim() !== platformProof) {
        return { status: "invalid_proof" as const };
      }

      const verified = await dependencies.verifier.verifyProof(platformProof);
      if (verified.status === "invalid") return { status: "invalid_proof" as const };
      if (verified.status === "unavailable") return { status: "provider_unavailable" as const };
      if (!/^\d{17}$/.test(verified.providerSubject)) {
        return { status: "provider_unavailable" as const };
      }
      return authenticateVerifiedSteamId(verified.providerSubject);
    },

    /** Only call after a separate trusted provider assertion has been verified. */
    authenticateVerifiedSteamId,
  };
}

export type SteamAuthService = ReturnType<typeof createSteamAuthService>;
