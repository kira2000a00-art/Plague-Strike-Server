import { createHash, randomUUID } from "node:crypto";
import type { ReservationTokenProtector } from "./reservation-token-protector.js";
import type { AdmissionGrantClaims, AuthenticatedPlayerIdentity } from "./admission.js";
import type {
  CreateReservationCommand,
  CreateReservationResult,
  ReservationCreationStore,
} from "./postgres-admission-store.js";

export interface TrustedMatchAllocation {
  /** Must be produced by the trusted backend match allocator, never copied from client input. */
  allocationRequestId: string;
  matchId: string;
  serverInstanceId: string;
  serverProcessGeneration: number;
}

export interface AdmissionGrantSigner {
  sign(claims: AdmissionGrantClaims): Promise<string>;
}

export type ReservationIssueResult =
  | { status: "issued"; reservationId: string; token: string; expiresAtSeconds: number }
  | { status: "allocation_request_conflict" };

function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value;
}

/** Internal backend service. Its allocation argument must come from a trusted allocator. */
export function createReservationIssuer(dependencies: {
  store: ReservationCreationStore;
  signer: AdmissionGrantSigner;
  tokenProtector: ReservationTokenProtector;
  issuer: string;
  audience: string;
  grantLifetimeSeconds: number;
  protocolVersion: number;
  now?: () => number;
  createId?: () => string;
}) {
  const now = dependencies.now ?? (() => Math.floor(Date.now() / 1000));
  const createId = dependencies.createId ?? randomUUID;
  if (!validIdentifier(dependencies.issuer) || !validIdentifier(dependencies.audience)) {
    throw new TypeError("Issuer and audience are required.");
  }
  if (!Number.isSafeInteger(dependencies.grantLifetimeSeconds) || dependencies.grantLifetimeSeconds < 1 ||
      dependencies.grantLifetimeSeconds > 300) {
    throw new TypeError("grantLifetimeSeconds must be from 1 to 300 seconds.");
  }
  if (!Number.isSafeInteger(dependencies.protocolVersion) || dependencies.protocolVersion < 1) {
    throw new TypeError("protocolVersion must be a positive integer.");
  }

  return {
    async issue(identity: AuthenticatedPlayerIdentity, allocation: TrustedMatchAllocation): Promise<ReservationIssueResult> {
      if (!validIdentifier(identity.accountId) || !validIdentifier(identity.providerSubject) ||
          !validIdentifier(allocation.allocationRequestId) || !validIdentifier(allocation.matchId) ||
          !validIdentifier(allocation.serverInstanceId) ||
          !Number.isSafeInteger(allocation.serverProcessGeneration) || allocation.serverProcessGeneration < 1) {
        throw new TypeError("Identity and trusted allocation fields must be valid identifiers.");
      }
      const issuedAt = now();
      const expiresAtSeconds = issuedAt + dependencies.grantLifetimeSeconds;
      const reservationId = createId();
      const grantId = createId();
      const claims: AdmissionGrantClaims = {
        iss: dependencies.issuer,
        aud: dependencies.audience,
        sub: identity.accountId,
        jti: grantId,
        iat: issuedAt,
        nbf: issuedAt,
        exp: expiresAtSeconds,
        match_id: allocation.matchId,
        server_instance_id: allocation.serverInstanceId,
        server_process_generation: allocation.serverProcessGeneration,
        reservation_id: reservationId,
        identity_provider: identity.provider,
        identity_subject: identity.providerSubject,
        protocol_version: dependencies.protocolVersion,
      };

      const fingerprint = createHash("sha256").update(JSON.stringify({
        accountId: identity.accountId,
        provider: identity.provider,
        providerSubject: identity.providerSubject,
        allocationRequestId: allocation.allocationRequestId,
        matchId: allocation.matchId,
        serverInstanceId: allocation.serverInstanceId,
        serverProcessGeneration: allocation.serverProcessGeneration,
        issuer: dependencies.issuer,
        audience: dependencies.audience,
        protocolVersion: dependencies.protocolVersion,
      }), "utf8").digest("hex");
      const protectionContext = allocation.allocationRequestId + ":" + fingerprint;

      const command: CreateReservationCommand = {
        reservationId,
        allocationRequestId: allocation.allocationRequestId,
        accountId: identity.accountId,
        matchId: allocation.matchId,
        serverInstanceId: allocation.serverInstanceId,
        serverProcessGeneration: allocation.serverProcessGeneration,
        expiresAtSeconds,
      };

      // Recover an active, already-persisted grant before depending on the signer.
      // The store revalidates the authoritative server and allocation under row locks.
      const recovered = await dependencies.store.recoverExistingReservation(command, fingerprint);
      if (recovered.status === "allocation_request_conflict") return recovered;
      if (recovered.status === "reused") {
        const recoveredToken = await dependencies.tokenProtector.open(
          recovered.protectedGrantToken,
          protectionContext,
        );
        return {
          status: "issued",
          reservationId: recovered.reservationId,
          token: recoveredToken,
          expiresAtSeconds: recovered.expiresAtSeconds,
        };
      }

      const token = await dependencies.signer.sign(claims);
      const protectedToken = await dependencies.tokenProtector.seal(token, protectionContext);
      const persisted: CreateReservationResult = await dependencies.store.createOrGetReservation(
        command, fingerprint, protectedToken,
      );
      if (persisted.status === "allocation_request_conflict") return persisted;
      if (persisted.status === "reused") {
        const recoveredToken = await dependencies.tokenProtector.open(
          persisted.protectedGrantToken,
          protectionContext,
        );
        return {
          status: "issued",
          reservationId: persisted.reservationId,
          token: recoveredToken,
          expiresAtSeconds: persisted.expiresAtSeconds,
        };
      }
      return { status: "issued", reservationId, token, expiresAtSeconds };
    },
  };
}
