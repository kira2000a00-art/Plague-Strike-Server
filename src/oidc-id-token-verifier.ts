import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AccountLinkProofVerifier, AccountLinkProvider } from "./account-identity-linking.js";

export type MobileIdentityProvider = Extract<AccountLinkProvider, "apple" | "google">;

export interface OidcIdTokenVerifierConfig {
  provider: MobileIdentityProvider;
  /** Exact client ID / audience registered with the identity provider. */
  audience: string;
  timeoutMs?: number;
  jwksCacheMaxAgeMs?: number;
  /** Test seam for deterministic local-key verification; production uses the fixed provider JWKS URL. */
  jwksResolver?: ReturnType<typeof createRemoteJWKSet>;
}

const PROVIDER_CONFIG = {
  apple: {
    algorithms: ["ES256"] as const,
    issuer: "https://appleid.apple.com",
    jwksUrl: "https://appleid.apple.com/auth/keys",
  },
  google: {
    algorithms: ["RS256"] as const,
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
  },
} as const;

/**
 * Verifies native Apple or Google ID tokens for first-login and account linking.
 *
 * JWKS endpoints and accepted algorithms are fixed by provider, never taken
 * from the untrusted token header. The challenge nonce is required and must
 * match exactly; email is deliberately not used as an account identifier.
 */
export class OidcIdTokenVerifier implements AccountLinkProofVerifier {
  readonly provider: MobileIdentityProvider;
  private readonly audience: string;
  private readonly issuer: string | readonly string[];
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(config: OidcIdTokenVerifierConfig) {
    if (config.provider !== "apple" && config.provider !== "google") {
      throw new TypeError("A supported mobile identity provider is required.");
    }
    if (typeof config.audience !== "string" ||
        config.audience.length === 0 ||
        config.audience.length > 512 ||
        config.audience.trim() !== config.audience) {
      throw new TypeError("A valid provider audience is required.");
    }

    const timeoutMs = config.timeoutMs ?? 5000;
    const cacheMaxAgeMs = config.jwksCacheMaxAgeMs ?? 600_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 15000) {
      throw new TypeError("JWKS timeout must be from 1000 to 15000 milliseconds.");
    }
    if (!Number.isSafeInteger(cacheMaxAgeMs) || cacheMaxAgeMs < 30_000 || cacheMaxAgeMs > 3_600_000) {
      throw new TypeError("JWKS cache age must be from 30000 to 3600000 milliseconds.");
    }

    this.provider = config.provider;
    this.audience = config.audience;
    this.issuer = PROVIDER_CONFIG[config.provider].issuer;
    this.jwks = config.jwksResolver ?? createRemoteJWKSet(new URL(PROVIDER_CONFIG[config.provider].jwksUrl), {
      timeoutDuration: timeoutMs,
      cooldownDuration: 30_000,
      cacheMaxAge: cacheMaxAgeMs,
    });
  }

  async verifyProof(
    idToken: string,
    context?: { ticketIdentity?: string; nonce?: string },
  ): Promise<
    | { status: "verified"; providerSubject: string }
    | { status: "invalid" }
    | { status: "unavailable" }
  > {
    if (typeof idToken !== "string" || idToken.length < 16 ||
        idToken.length > 12 * 1024 || idToken.trim() !== idToken ||
        typeof context?.nonce !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(context.nonce)) {
      return { status: "invalid" };
    }

    try {
      const { payload } = await jwtVerify(idToken, this.jwks, {
        algorithms: [...PROVIDER_CONFIG[this.provider].algorithms],
        issuer: this.issuer as string | string[],
        audience: this.audience,
        requiredClaims: ["sub", "nonce", "iat", "exp"],
        maxTokenAge: 600,
        clockTolerance: 5,
      });

      if (payload.nonce !== context.nonce ||
          typeof payload.sub !== "string" ||
          !/^[A-Za-z0-9._:-]{1,256}$/.test(payload.sub)) {
        return { status: "invalid" };
      }

      return { status: "verified", providerSubject: payload.sub };
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
      if (error instanceof TypeError || code === "ERR_JWKS_TIMEOUT" || code === "ERR_JWKS_INVALID") {
        return { status: "unavailable" };
      }
      return { status: "invalid" };
    }
  }
}
