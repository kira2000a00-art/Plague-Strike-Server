import type { AdmissionIdentityProvider, AuthenticatedPlayerIdentity } from "./admission.js";
import type { TrustedMatchAllocation } from "./reservation-issuer.js";
import type { ServicePrincipal } from "./service-request-auth.js";
import type { TrustedReservationIssueCommand } from "./reservation-issue-gateway.js";

export type SupportedPlatformProvider = Extract<AdmissionIdentityProvider, "steam" | "eos">;

export type PlatformProofResult =
  | { status: "verified"; providerSubject: string }
  | { status: "invalid" }
  | { status: "unavailable" };

/**
 * Provider-specific implementation must verify the raw platform proof with
 * Steam/EOS, including the configured game/product deployment identifiers.
 * It must return the subject from the verified provider response, never input.
 */
export interface PlatformIdentityVerifier {
  readonly provider: SupportedPlatformProvider;
  verifyProof(proof: string, context?: { ticketIdentity?: string }): Promise<PlatformProofResult>;
}

export interface PlayerAccountIdentityStore {
  /** Returns an existing canonical PSZ account linked to this verified identity. */
  findAccount(provider: SupportedPlatformProvider, providerSubject: string): Promise<string | null>;
}

export interface ActiveMatchAllocationStore {
  /** Reads only server-created, currently active allocations for this account. */
  findActiveAllocation(accountId: string): Promise<TrustedMatchAllocation | null>;
}

interface ReservationIssueProofRequest {
  provider: SupportedPlatformProvider;
  platformProof: string;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_PROOF_LENGTH = 12 * 1024;
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

function decodeBody(body: string | Uint8Array): string {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BODY_BYTES) {
    throw new TypeError("Invalid reservation issue request body size.");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function parseProofRequest(body: string | Uint8Array): ReservationIssueProofRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeBody(body));
  } catch {
    throw new TypeError("Invalid reservation issue request body.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError("Reservation issue request must be an object.");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "platformProof" || keys[1] !== "provider" ||
      (record.provider !== "steam" && record.provider !== "eos") ||
      typeof record.platformProof !== "string" ||
      record.platformProof.length === 0 || record.platformProof.length > MAX_PROOF_LENGTH ||
      record.platformProof.trim() !== record.platformProof) {
    throw new TypeError("Reservation issue request must contain only a supported provider and platform proof.");
  }
  return { provider: record.provider, platformProof: record.platformProof };
}

/**
 * Resolve the player solely from a verified Steam/EOS proof, then load the
 * allocation from trusted backend state. Client-supplied account/match/server
 * IDs are rejected rather than treated as authority.
 */
export function createTrustedReservationCommandResolver(dependencies: {
  platformVerifiers: Partial<Record<SupportedPlatformProvider, PlatformIdentityVerifier>>;
  accounts: PlayerAccountIdentityStore;
  allocations: ActiveMatchAllocationStore;
}) {
  return async (
    _principal: ServicePrincipal,
    rawBody: string | Uint8Array,
  ): Promise<TrustedReservationIssueCommand> => {
    const request = parseProofRequest(rawBody);
    const verifier = dependencies.platformVerifiers[request.provider];
    if (!verifier || verifier.provider !== request.provider) {
      throw new Error("Platform verifier is not configured.");
    }

    const proofResult = await verifier.verifyProof(request.platformProof);
    if (proofResult.status !== "verified" ||
        typeof proofResult.providerSubject !== "string" ||
        !SUBJECT_PATTERN.test(proofResult.providerSubject)) {
      throw new Error("Platform proof could not be verified.");
    }

    const accountId = await dependencies.accounts.findAccount(
      request.provider,
      proofResult.providerSubject,
    );
    if (typeof accountId !== "string" || !ACCOUNT_PATTERN.test(accountId)) {
      throw new Error("No linked PSZ account exists for this platform identity.");
    }

    const identity: AuthenticatedPlayerIdentity = {
      accountId,
      provider: request.provider,
      providerSubject: proofResult.providerSubject,
    };
    const allocation = await dependencies.allocations.findActiveAllocation(accountId);
    if (!allocation || typeof allocation !== "object" ||
        typeof allocation.allocationRequestId !== "string" ||
        !ACCOUNT_PATTERN.test(allocation.allocationRequestId) ||
        typeof allocation.matchId !== "string" || !ACCOUNT_PATTERN.test(allocation.matchId) ||
        typeof allocation.serverInstanceId !== "string" || !ACCOUNT_PATTERN.test(allocation.serverInstanceId) ||
        !Number.isSafeInteger(allocation.serverProcessGeneration) || allocation.serverProcessGeneration < 1) {
      throw new Error("No valid active match allocation exists for this account.");
    }

    return { identity, allocation };
  };
}
