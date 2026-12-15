import { importPKCS8, importSPKI, jwtVerify, SignJWT } from "jose";
import type { KeyLike, JWTPayload } from "jose";
import { parseAdmissionGrantClaims, type AdmissionGrantClaims, type AdmissionGrantVerifier, type GrantVerificationResult } from "./admission.js";

export const ADMISSION_GRANT_TYP = "psz-admission+jwt";
export const ADMISSION_GRANT_ALGORITHM = "ES256";

export interface JoseAdmissionKeyPolicy {
  issuer: string;
  audience: string;
  clockSkewSeconds?: number;
}

export interface JoseAdmissionGrantIssuerOptions extends JoseAdmissionKeyPolicy {
  privateKeyPem: string;
  keyId?: string;
  maxGrantLifetimeSeconds: number;
}

export interface JoseAdmissionGrantVerifierOptions extends JoseAdmissionKeyPolicy {
  publicKeyPem: string;
}

function validateKeyPolicy(policy: JoseAdmissionKeyPolicy): number {
  if (!policy.issuer || policy.issuer.trim() !== policy.issuer) {
    throw new TypeError("A non-empty issuer is required.");
  }
  if (!policy.audience || policy.audience.trim() !== policy.audience) {
    throw new TypeError("A non-empty audience is required.");
  }
  const skew = policy.clockSkewSeconds ?? 5;
  if (!Number.isSafeInteger(skew) || skew < 0 || skew > 30) {
    throw new TypeError("clockSkewSeconds must be an integer from 0 to 30.");
  }
  return skew;
}

/**
 * Creates an ES256 admission-grant signer. The private key must be supplied
 * by secret/configuration infrastructure and must never be committed to source.
 */
export async function createJoseAdmissionGrantIssuer(options: JoseAdmissionGrantIssuerOptions) {
  const skew = validateKeyPolicy(options);
  void skew;
  if (!Number.isSafeInteger(options.maxGrantLifetimeSeconds) || options.maxGrantLifetimeSeconds < 1) {
    throw new TypeError("maxGrantLifetimeSeconds must be a positive integer.");
  }
  if (options.keyId !== undefined && (!options.keyId || options.keyId.trim() !== options.keyId)) {
    throw new TypeError("keyId must be a non-empty trimmed string when provided.");
  }
  const privateKey = await importPKCS8(options.privateKeyPem, ADMISSION_GRANT_ALGORITHM);

  return {
    async sign(claims: AdmissionGrantClaims): Promise<string> {
      const parsed = parseAdmissionGrantClaims(claims);
      if (!parsed || parsed.iss !== options.issuer || parsed.aud !== options.audience) {
        throw new TypeError("Admission grant claims do not match the configured issuer/audience schema.");
      }
      if (parsed.exp <= parsed.iat || parsed.nbf > parsed.exp ||
        parsed.exp - parsed.iat > options.maxGrantLifetimeSeconds) {
        throw new TypeError("Admission grant lifetime is invalid.");
      }

      const protectedHeader: Record<string, string> = { alg: ADMISSION_GRANT_ALGORITHM, typ: ADMISSION_GRANT_TYP };
      if (options.keyId) protectedHeader.kid = options.keyId;

      return new SignJWT({
        match_id: parsed.match_id,
        server_instance_id: parsed.server_instance_id,
        reservation_id: parsed.reservation_id,
        identity_provider: parsed.identity_provider,
        identity_subject: parsed.identity_subject,
        protocol_version: parsed.protocol_version,
      })
        .setProtectedHeader(protectedHeader)
        .setIssuer(parsed.iss)
        .setAudience(parsed.aud)
        .setSubject(parsed.sub)
        .setJti(parsed.jti)
        .setIssuedAt(parsed.iat)
        .setNotBefore(parsed.nbf)
        .setExpirationTime(parsed.exp)
        .sign(privateKey);
    },
  };
}

/**
 * Creates a verifier from a trusted, preconfigured public key. No key URL or
 * token-controlled key reference is accepted. Invalid tokens fail closed.
 */
export async function createJoseAdmissionGrantVerifier(
  options: JoseAdmissionGrantVerifierOptions,
): Promise<AdmissionGrantVerifier> {
  const clockSkewSeconds = validateKeyPolicy(options);
  const publicKey = await importSPKI(options.publicKeyPem, ADMISSION_GRANT_ALGORITHM);

  return {
    async verify(token: string): Promise<GrantVerificationResult> {
      try {
        const { payload } = await jwtVerify(token, publicKey, {
          algorithms: [ADMISSION_GRANT_ALGORITHM],
          issuer: options.issuer,
          audience: options.audience,
          typ: ADMISSION_GRANT_TYP,
          clockTolerance: clockSkewSeconds,
          requiredClaims: [
            "iss", "aud", "sub", "jti", "iat", "nbf", "exp",
            "match_id", "server_instance_id", "reservation_id",
            "identity_provider", "identity_subject", "protocol_version",
          ],
        });
        return { status: "verified", payload: payload as JWTPayload };
      } catch {
        return { status: "invalid" };
      }
    },
  };
}

/** Type-only helper for callers that hold a pre-imported JOSE key. */
export type JoseAdmissionPublicKey = KeyLike;
