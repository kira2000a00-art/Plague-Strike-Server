# 027 — Reservation issuance runtime integration

## Current implementation

The PostgreSQL API runtime now composes the existing issuance primitives into a private HTTP route:

`POST /internal/reservations`

The route requires:

- `Content-Type: application/json`;
- no browser `Origin` header;
- `x-psz-service-key-id`;
- `x-psz-service-timestamp`;
- `x-psz-service-nonce`;
- `x-psz-service-signature`.

The HMAC signature covers the exact method, request target, timestamp, nonce, and SHA-256 digest of the raw request body. The nonce is claimed atomically in PostgreSQL. The configured matchmaker principal has only `reservation:issue`.

The request body must contain exactly:

```json
{
  "provider": "steam",
  "platformProof": "<hex-encoded Steam Web API ticket>"
}
```

The runtime currently wires only the Steam verifier. EOS is not enabled and requests for it fail closed.

## Trust and persistence flow

1. HMAC service authentication and replay protection.
2. Steam Publisher Web API ticket verification with the configured AppID.
3. Read-only lookup of the verified SteamID in `account_platform_identities`.
4. Active allocation lookup in `match_allocations`, joined with `server_instances`.
5. Eligibility checks for allocation expiry, server state, and recent heartbeat.
6. ES256 Admission Grant creation.
7. Reservation and AES-256-GCM protected grant persistence in PostgreSQL.
8. Return of the plaintext signed grant to the authenticated matchmaker caller.

The player, match, server, and allocation IDs are never accepted from the request body. The matchmaker must provide a real platform ticket and the allocation must already exist in trusted backend state.

## Configuration

The process requires the following additional deployment secrets/configuration:

- `ADMISSION_GRANT_PRIVATE_KEY_PEM`: unencrypted P-256 PKCS#8 private key.
- `ADMISSION_GRANT_KEY_ID`: protected JWT `kid`.
- `ADMISSION_GRANT_ISSUER`, `ADMISSION_GRANT_AUDIENCE`.
- `ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64`: canonical Base64 32-byte AES-256-GCM key, independent of the signing key.
- `MATCHMAKER_SERVICE_KEY_ID`, `MATCHMAKER_SERVICE_SECRET`: HMAC service credentials.
- `ADMISSION_GRANT_LIFETIME_SECONDS`: default 90, allowed 1–300.
- `ADMISSION_PROTOCOL_VERSION`: default 1.
- `SERVER_HEARTBEAT_MAX_AGE_SECONDS`: default 30, allowed 5–3600.

The API startup validates the configuration and imports the ES256 private key before listening. Apply migrations 001–021 separately before startup. Migration 021 extends the shared session rate-limit action constraint for player admission. No real secret belongs in Git.

## What CI verifies

The test suite covers the composed runtime using generated test keys, a mocked Steam response, and a fake PostgreSQL pool. It verifies that a correctly signed service request passes through proof verification, account lookup, live allocation lookup, reservation persistence, and produces a verifiable ES256 grant. The persisted token is encrypted and differs from the returned plaintext token.

The full CI also runs TypeScript type-checking, production compilation, all tests, and a PostgreSQL 16 backup/restore drill.

These checks do not contact Valve, a production database, or a deployed matchmaker. They do not prove that deployment secrets are configured or that the route is reachable only through a private network.

## Remaining integration work

- Build and deploy a real matchmaker/allocator that selects a server, reserves capacity, and writes allocation records only after successful server selection.
- Add a separately authenticated Dedicated Server redemption endpoint. The existing `createAdmissionService`, JOSE verifier, and PostgreSQL admission store are primitives, not a live server-facing HTTP protocol.
- Define the Dedicated Server's cryptographic service identity and key-rotation policy before enabling redemption.
- Configure production secret management, private networking, TLS termination, rate/abuse controls, metrics, and alerting.
- Verify the Steam ticket identity expected by the actual game client and exercise the flow with a real Steam application ticket.
- Integrate and test the backend protocol in the UE Dedicated Server. No UE or game-server runtime test has been performed.

Do not mark official matchmaking or player admission as production-ready until allocator, capacity reservation, per-server key provisioning, private deployment, and UE Dedicated Server integration are complete.
