import type { AuthenticatedPlayerIdentity } from "./admission.js";
import type { ReservationIssueResult, TrustedMatchAllocation } from "./reservation-issuer.js";
import type { ServiceRequestInput, ServicePrincipal } from "./service-request-auth.js";
import type { createServiceRequestAuthenticator } from "./service-request-auth.js";

export interface TrustedReservationIssueCommand {
  identity: AuthenticatedPlayerIdentity;
  allocation: TrustedMatchAllocation;
}

export interface ReservationIssueGatewayRequest extends ServiceRequestInput {}

/**
 * Composes service authentication with trusted identity/allocation resolution.
 * The resolver must validate the player's opaque session credential and load
 * allocation from server-side state; it must never trust IDs supplied by a client.
 */
export function createReservationIssueGateway(dependencies: {
  authenticator: ReturnType<typeof createServiceRequestAuthenticator>;
  resolveTrustedCommand: (
    principal: ServicePrincipal,
    rawBody: string | Uint8Array,
  ) => Promise<TrustedReservationIssueCommand>;
  issuer: {
    issue(
      identity: AuthenticatedPlayerIdentity,
      allocation: TrustedMatchAllocation,
    ): Promise<ReservationIssueResult>;
  };
}) {
  return {
    async issue(request: ReservationIssueGatewayRequest):
      Promise<
        | { status: "issued"; reservationId: string; token: string; expiresAtSeconds: number }
        | { status: "allocation_request_conflict" }
        | { status: "rejected"; reason: "invalid" | "expired" | "forbidden" | "replayed" | "unavailable" }
      > {
      const authentication = await dependencies.authenticator.authenticate(request, "reservation:issue");
      if (authentication.status !== "authenticated") {
        return { status: "rejected", reason: authentication.status };
      }

      try {
        const command = await dependencies.resolveTrustedCommand(authentication.principal, request.body);
        return await dependencies.issuer.issue(command.identity, command.allocation);
      } catch {
        // Fail closed: do not reveal session, allocation, signer, or database details.
        return { status: "rejected", reason: "unavailable" };
      }
    },
  };
}
