/**
 * Plague-Strike Zombie — provider-neutral admission orchestration.
 *
 * Security boundary:
 * - AdmissionGrantVerifier must verify the JWS signature with a pinned algorithm/key
 *   policy and validate the protected `typ` header before returning payload.
 * - AuthenticatedPlayerIdentity must come from a trusted platform-auth adapter,
 *   never from an untrusted client field.
 * - AdmissionStore.consumeGrant must atomically validate and consume the current
 *   reservation and enforce global uniqueness of jti across all server instances.
 *
 * This module deliberately contains no JWT implementation or production database.
 */

export type AdmissionIdentityProvider = "steam" | "eos" | "apple" | "google";

export interface AdmissionGrantClaims {
  iss: string;
  aud: string;
  sub: string;
  jti: string;
  iat: number;
  nbf: number;
  exp: number;
  match_id: string;
  server_instance_id: string;
  server_process_generation: number;
  reservation_id: string;
  identity_provider: AdmissionIdentityProvider;
  identity_subject: string;
  protocol_version: number;
}

export interface AuthenticatedPlayerIdentity {
  /** Canonical PSZ account ID resolved by a trusted provider adapter. */
  accountId: string;
  provider: AdmissionIdentityProvider;
  /** Provider subject obtained from successful platform authentication. */
  providerSubject: string;
}

export interface AdmissionContext {
  matchId: string;
  serverInstanceId: string;
  serverProcessGeneration: number;
  identity: AuthenticatedPlayerIdentity;
}

export type GrantVerificationResult =
  | { status: "verified"; payload: unknown }
  | { status: "invalid" }
  | { status: "unavailable" };

export interface AdmissionGrantVerifier {
  /**
   * Verify signature, pinned algorithm, trusted key, and protected typ header.
   * This adapter must not fetch keys from token-controlled URLs.
   */
  verify(token: string): Promise<GrantVerificationResult>;
}

export type ConsumeGrantResult =
  | { status: "consumed" }
  | { status: "already_consumed" }
  | { status: "reservation_mismatch" }
  | { status: "stale_process" }
  | { status: "reservation_expired" }
  | { status: "unavailable" };

export interface ConsumeGrantCommand {
  grantId: string;
  accountId: string;
  matchId: string;
  serverInstanceId: string;
  serverProcessGeneration: number;
  reservationId: string;
  grantExpiresAtSeconds: number;
  nowSeconds: number;
}

export interface AdmissionStore {
  /**
   * MUST be one atomic operation in a shared authoritative store.
   * It must compare account/match/server/reservation, require a currently
   * reserved and unexpired reservation, and consume both reservation and grantId.
   * Concurrent attempts across processes/regions must result in at most one success.
   */
  consumeGrant(command: ConsumeGrantCommand): Promise<ConsumeGrantResult>;
}

export interface AdmissionPolicy {
  issuer: string;
  audience: string;
  maxGrantLifetimeSeconds: number;
  clockSkewSeconds: number;
}

export type AdmissionDecision =
  | { admitted: true; accountId: string; reservationId: string }
  | { admitted: false; reason:
      | "invalid_token"
      | "verifier_unavailable"
      | "invalid_claims"
      | "wrong_issuer_or_audience"
      | "not_yet_valid"
      | "expired"
      | "invalid_lifetime"
      | "identity_mismatch"
      | "wrong_match"
      | "wrong_server"
      | "stale_server_process"
      | "reservation_already_used"
      | "reservation_mismatch"
      | "reservation_expired"
      | "admission_store_unavailable" };

const PROVIDERS = new Set<AdmissionIdentityProvider>(["steam", "eos", "apple", "google"]);
const MAX_TOKEN_LENGTH = 8192;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength = 256): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.trim() === value && value.length <= maxLength;
}

function isUnixSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Runtime schema validation for an already signature-verified JWT payload. */
export function parseAdmissionGrantClaims(value: unknown): AdmissionGrantClaims | null {
  if (!isRecord(value)) return null;
  const provider = value.identity_provider;
  if (
    !isBoundedString(value.iss) ||
    !isBoundedString(value.aud) ||
    !isBoundedString(value.sub) ||
    !isBoundedString(value.jti, 128) ||
    !isUnixSeconds(value.iat) ||
    !isUnixSeconds(value.nbf) ||
    !isUnixSeconds(value.exp) ||
    !isBoundedString(value.match_id) ||
    !isBoundedString(value.server_instance_id) ||
    !Number.isSafeInteger(value.server_process_generation) || (value.server_process_generation as number) < 1 ||
    !isBoundedString(value.reservation_id) ||
    typeof provider !== "string" || !PROVIDERS.has(provider as AdmissionIdentityProvider) ||
    !isBoundedString(value.identity_subject) ||
    typeof value.protocol_version !== "number" ||
    !Number.isSafeInteger(value.protocol_version) || value.protocol_version < 1
  ) return null;

  return {
    iss: value.iss,
    aud: value.aud,
    sub: value.sub,
    jti: value.jti,
    iat: value.iat,
    nbf: value.nbf,
    exp: value.exp,
    match_id: value.match_id,
    server_instance_id: value.server_instance_id,
    server_process_generation: value.server_process_generation as number,
    reservation_id: value.reservation_id,
    identity_provider: provider as AdmissionIdentityProvider,
    identity_subject: value.identity_subject,
    protocol_version: value.protocol_version,
  };
}

export function createAdmissionService(dependencies: {
  verifier: AdmissionGrantVerifier;
  store: AdmissionStore;
  policy: AdmissionPolicy;
  now?: () => number;
}) {
  const { verifier, store, policy } = dependencies;
  const now = dependencies.now ?? (() => Math.floor(Date.now() / 1000));

  if (!isBoundedString(policy.issuer) || !isBoundedString(policy.audience)) {
    throw new TypeError("Admission issuer and audience are required.");
  }
  if (!Number.isSafeInteger(policy.maxGrantLifetimeSeconds) || policy.maxGrantLifetimeSeconds < 1) {
    throw new TypeError("maxGrantLifetimeSeconds must be a positive integer.");
  }
  if (!Number.isSafeInteger(policy.clockSkewSeconds) || policy.clockSkewSeconds < 0 || policy.clockSkewSeconds > 30) {
    throw new TypeError("clockSkewSeconds must be an integer from 0 to 30.");
  }

  return {
    async admit(token: string, context: AdmissionContext): Promise<AdmissionDecision> {
      if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
        return { admitted: false, reason: "invalid_token" };
      }

      let verification: GrantVerificationResult;
      try {
        verification = await verifier.verify(token);
      } catch {
        return { admitted: false, reason: "verifier_unavailable" };
      }
      if (verification.status === "invalid") return { admitted: false, reason: "invalid_token" };
      if (verification.status === "unavailable") {
        return { admitted: false, reason: "verifier_unavailable" };
      }

      const claims = parseAdmissionGrantClaims(verification.payload);
      if (claims === null) return { admitted: false, reason: "invalid_claims" };
      if (claims.iss !== policy.issuer || claims.aud !== policy.audience) {
        return { admitted: false, reason: "wrong_issuer_or_audience" };
      }

      const nowSeconds = now();
      const skew = policy.clockSkewSeconds;
      if (claims.iat > nowSeconds + skew || claims.nbf > nowSeconds + skew) {
        return { admitted: false, reason: "not_yet_valid" };
      }
      if (claims.exp <= nowSeconds - skew) return { admitted: false, reason: "expired" };
      if (claims.exp <= claims.iat || claims.nbf > claims.exp ||
        claims.exp - claims.iat > policy.maxGrantLifetimeSeconds) {
        return { admitted: false, reason: "invalid_lifetime" };
      }

      if (claims.sub !== context.identity.accountId ||
        claims.identity_provider !== context.identity.provider ||
        claims.identity_subject !== context.identity.providerSubject) {
        return { admitted: false, reason: "identity_mismatch" };
      }
      if (claims.match_id !== context.matchId) {
        return { admitted: false, reason: "wrong_match" };
      }
      if (claims.server_instance_id !== context.serverInstanceId) {
        return { admitted: false, reason: "wrong_server" };
      }
      if (claims.server_process_generation !== context.serverProcessGeneration) {
        return { admitted: false, reason: "stale_server_process" };
      }

      let consumed: ConsumeGrantResult;
      try {
        consumed = await store.consumeGrant({
          grantId: claims.jti,
          accountId: claims.sub,
          matchId: claims.match_id,
          serverInstanceId: claims.server_instance_id,
          serverProcessGeneration: claims.server_process_generation,
          reservationId: claims.reservation_id,
          grantExpiresAtSeconds: claims.exp,
          nowSeconds,
        });
      } catch {
        return { admitted: false, reason: "admission_store_unavailable" };
      }

      switch (consumed.status) {
        case "consumed":
          return { admitted: true, accountId: claims.sub, reservationId: claims.reservation_id };
        case "already_consumed":
          return { admitted: false, reason: "reservation_already_used" };
        case "reservation_mismatch":
          return { admitted: false, reason: "reservation_mismatch" };
        case "stale_process":
          return { admitted: false, reason: "stale_server_process" };
        case "reservation_expired":
          return { admitted: false, reason: "reservation_expired" };
        case "unavailable":
          return { admitted: false, reason: "admission_store_unavailable" };
      }
    },
  };
}