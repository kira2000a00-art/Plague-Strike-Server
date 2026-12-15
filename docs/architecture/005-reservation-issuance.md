# Reservation issuance and trusted match allocation

## Scope

This module adds the internal backend operation that turns an authenticated player identity and a trusted match allocation into a one-time admission reservation plus an ES256-signed admission grant.

## Trust boundary

`createReservationIssuer().issue(identity, allocation)` is an internal service API, not a public client endpoint. The `identity` must be produced by a successful Steam/EOS/platform authentication adapter. The `allocation` must be produced by the trusted matchmaking allocator. Never accept `matchId`, `serverInstanceId`, or `allocationRequestId` directly from an unauthenticated game client.

The TypeScript types document this boundary but do not authenticate callers. The future HTTP/RPC layer must enforce service-to-service authorization before invoking this function.

## Flow

1. Validate canonical account identity and allocation identifiers.
2. Generate independent reservation and grant IDs.
3. Build claims binding account, provider subject, match, server instance, reservation, issuer, audience, protocol version, and a maximum 300-second lifetime (configured lower in deployment).
4. Sign using the injected admission signer. Private key custody remains outside the repository.
5. Persist the reservation using a unique allocation request ID.
6. Return the signed token only after persistence succeeds.

If signing fails, no reservation is written. If persistence fails or the allocation request ID already exists, no token is returned. A repeated allocation request is reported as a conflict; this initial implementation does not replay the original token. A later idempotency design may securely store encrypted issuance results or reissue a grant against the same active reservation.

## Persistence

Migration `002_reservation_allocation_request.sql` adds a nullable unique allocation request ID. It is nullable for compatibility with existing reservations created before this feature. New reservations created through `PostgresAdmissionStore.createReservation` always supply it. The unique index prevents the allocator from creating multiple reservations for one request.

Apply migrations in order: `001_admission_store.sql`, then `002_reservation_allocation_request.sql`.

## Not implemented

- Steam/EOS authentication adapters.
- Matchmaking algorithm or queue management.
- Public HTTP endpoints and service-to-service authorization.
- Reservation cancellation, capacity enforcement, and server health/capacity validation.
- Token replay response recovery for an allocation request retry.
- Production key management, database deployment, monitoring, and UE Dedicated Server integration.

This is an internal issuance primitive, not a production matchmaking service.
