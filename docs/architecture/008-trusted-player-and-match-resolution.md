# Trusted player identity and match allocation resolution

> Historical contract note. Current implementation status: the Steam ticket verifier and trusted reservation runtime are implemented and CI-tested; EOS is not wired into the current runtime. Account linking now supports Steam and conditionally Apple/Google. Atomic match allocation and the Dedicated Server lifecycle are covered by later architecture documents. This note describes the original trust contract, not a complete list of remaining work.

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

The provider interface preserves separate Steam and EOS identities. The Steam Publisher Web API ticket verifier is implemented and wired into trusted reservation issuance. An EOS Connect/Auth verifier is not currently wired into the API runtime. Account login/linking for Apple and Google is separate and does not make their ID tokens valid match-admission proofs.

## Match allocation chain

The trusted matchmaking process writes allocations to PostgreSQL through `PostgresMatchAllocationStore.createAllocation`. The resolver reads only a non-expired row in `allocated` state for the canonical account ID returned by the identity store. Client-supplied match/server/allocation identifiers are not accepted.

The store enforces one active allocation per account and unique allocation request IDs. Expired allocations are transitioned before a new allocation is inserted. The existing reservation store independently enforces uniqueness of allocation request IDs when issuing the admission reservation.

The current implementation has a separate atomic match-allocation store and authenticated match-allocation endpoint, plus Dedicated Server heartbeat and lifecycle control. See architecture documents 029–032 for those later implementation details.

## Failure behavior

Invalid provider proofs, missing account links, absent/expired allocations, and adapter errors abort issuance. The gateway returns a generic unavailable/rejected result and does not return internal provider or database errors.

## Deployment requirements and remaining work

- Keep the configured Steam proof verifier server-side; do not claim EOS admission support until an EOS verifier is implemented, configured and tested. Never accept a client-provided provider subject as proof.
- The canonical account identity lookup is implemented in `PostgresPlayerAccountIdentityStore`. Account linking is implemented separately for Steam and conditionally Apple/Google; it does not expand the match-admission proof contract.
- Apply all database migrations in numeric order. Migration 005 is the original account-provider mapping baseline; migration 018 later extends the shared identity table for Apple/Google account-login identities.
- Restrict allocation writes to the matchmaking service database role; game clients receive no database credentials.
- Implement the allocator, server capacity/health checks, allocation cancellation/expiry worker, and allocation-to-reservation state transition.
- Integrate the HTTP route, TLS, rate limiting, and secret management.
- Integrate the dedicated-server admission context and UE server.

These contracts alone do not establish production readiness. The current runtime wires Steam for reservation admission; EOS remains unconfigured and unsupported for admission.
