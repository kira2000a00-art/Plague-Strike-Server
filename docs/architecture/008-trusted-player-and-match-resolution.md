# Trusted player identity and match allocation resolution

## Request contract

The internal reservation issue request body contains exactly two fields:

```json
{
  "provider": "steam",
  "platformProof": "<short-lived platform authentication proof>"
}
```

The HMAC-authenticated backend caller supplies this body. The resolver rejects extra fields, including account ID, match ID, and server instance ID. The exact raw body is verified by the service-request HMAC layer before parsing.

## Player identity chain

1. The resolver selects the configured provider verifier using the requested provider.
2. A provider-specific verifier validates the proof with the real Steam or Epic Online Services authentication mechanism, using the configured app/product/deployment identity.
3. The verifier returns the provider subject from its verified response. It must never echo an unverified subject supplied in the request.
4. The account identity store maps the verified provider subject to an existing canonical PSZ account.
5. The resolver rejects unknown/unlinked accounts. Account linking and account provisioning are separate authenticated workflows.

The interfaces support separate Steam and EOS implementations. This repository change does not claim to implement Steam ticket verification, EOS Connect/Auth verification, or account linking. Those provider-specific adapters still need to be implemented and tested against the project's actual Steam App ID and EOS Product/Sandbox/Deployment configuration.

## Match allocation chain

The trusted matchmaking process writes allocations to PostgreSQL through `PostgresMatchAllocationStore.createAllocation`. The resolver reads only a non-expired row in `allocated` state for the canonical account ID returned by the identity store. Client-supplied match/server/allocation identifiers are not accepted.

The store enforces one active allocation per account and unique allocation request IDs. Expired allocations are transitioned before a new allocation is inserted. The existing reservation store independently enforces uniqueness of allocation request IDs when issuing the admission reservation.

The matchmaker must validate server health/capacity and atomically select the server before writing an allocation. That allocator algorithm, server heartbeat/health registry, cancellation lifecycle, and transition from allocation to reservation-issued are not implemented here.

## Failure behavior

Invalid provider proofs, missing account links, absent/expired allocations, and adapter errors abort issuance. The gateway returns a generic unavailable/rejected result and does not return internal provider or database errors.

## Deployment requirements and remaining work

- Implement and configure actual Steam and EOS proof verifiers; never accept a client-provided provider subject as proof.
- The canonical account identity lookup is implemented in `PostgresPlayerAccountIdentityStore`; the secure account-linking workflow is still required.
- Configure a PostgreSQL connection with migrations 001–005 applied in order. Migration 005 provides the read-only canonical provider identity mapping used by the resolver.
- Restrict allocation writes to the matchmaking service database role; game clients receive no database credentials.
- Implement the allocator, server capacity/health checks, allocation cancellation/expiry worker, and allocation-to-reservation state transition.
- Integrate the HTTP route, TLS, rate limiting, and secret management.
- Integrate the dedicated-server admission context and UE server.

No production readiness or Steam/EOS verification is claimed by these contracts alone.
