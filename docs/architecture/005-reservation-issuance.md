# Reservation issuance and trusted match allocation

## Scope

The backend composes the reservation issuer into two distinct HTTP routes:

- `POST /internal/reservations`: private matchmaker-to-backend route authenticated with service HMAC.
- `POST /v1/admission/grant`: player-facing route authenticated with a PSZ session.

The private route remains service-to-service and rejects browser Origin requests. The player route derives the canonical account from the session, reads the linked Steam identity and active allocation from trusted PostgreSQL state, and accepts only `buildId` plus `protocolVersion` from the client.

## Runtime flow

1. The matchmaker sends a JSON body containing only `provider` and `platformProof`.
2. The caller signs the exact HTTP method, request target, timestamp, nonce, and raw body digest with the configured HMAC service key.
3. The API validates the service key, timestamp, signature, permission, and one-time nonce before parsing or verifying the player proof.
4. The Steam Publisher Web API verifies the ticket using the configured AppID and the existing login ticket identity.
5. PostgreSQL resolves the verified SteamID to an already-linked canonical PSZ account. This route does not create accounts or link identities.
6. PostgreSQL loads the account's active match allocation and requires the assigned server to be in an eligible state with a fresh heartbeat.
7. The issuer creates an ES256 Admission Grant bound to account, Steam subject, match, server instance, reservation, issuer, audience, and protocol version.
8. PostgreSQL persists the reservation and an AES-256-GCM encrypted copy of the grant. The plaintext grant is returned only to the authenticated matchmaker service.

## Player-facing route security properties

- Cookie sessions require an allowlisted Origin and a valid session-bound CSRF token.
- Native Bearer sessions are accepted only without a browser Origin header.
- The account ID comes exclusively from the authenticated PSZ session. The client cannot submit account, match, server, allocation, or provider-subject identifiers.
- The route reads an already-linked Steam subject for that account and the account's active allocation from PostgreSQL; it never creates or links identities.
- The submitted build ID must match the assigned Dedicated Server's registered build. The protocol version must match the runtime configuration.
- The existing issuer's persisted allocation-request idempotency recovers the original reservation and encrypted grant response after a lost response.
- A draining server may recover an existing issuance retry but cannot receive a new reservation.
- Responses are `no-store`, and issuance uses shared account/client rate limits.

## Security properties

- Client-supplied account, match, server, and allocation IDs are not accepted as authority.
- The service HMAC nonce is claimed atomically in PostgreSQL to reject replay across API instances.
- The service principal is configured server-side with only `reservation:issue`.
- The private signing key and separate 32-byte token-encryption key are injected through deployment configuration.
- The reservation lifetime is configurable from 1 to 300 seconds; the default deployment parser value is 90 seconds.
- A repeated allocation request with an identical issuance fingerprint can recover the same reservation and original grant while it remains reserved and unexpired. Different identity/allocation data conflicts.
- Only the Steam verifier is wired into this runtime. EOS requests fail closed until an EOS verifier is implemented and explicitly configured.

## Required migrations

Apply migrations 001–021 in order before starting the runtime. Migration 021 adds the `admission` action to the shared session/account/client rate-limit bucket constraint. The API process does not run migrations automatically. Migration 014 provides the Dedicated Server registry used by the heartbeat eligibility check; migration 015 adds encrypted idempotent issuance persistence.

## Remaining work

- A real matchmaking orchestrator must create allocations only after capacity reservation and server selection. The current store is a persistence adapter, not a matchmaking algorithm.
- Dedicated Server heartbeat provisioning, secret rotation, and production network policy must be deployed and exercised.
- A separate authenticated Dedicated Server redemption endpoint/service must be composed and integration-tested. The existing admission verifier/store primitives alone do not mean the game server redemption flow is live.
- UE Dedicated Server integration, live Steam credentials, production key management, and production database deployment have not been tested.

This integrates private service issuance and player-facing session issuance, but it is not a complete production matchmaking or Dedicated Server admission deployment.
