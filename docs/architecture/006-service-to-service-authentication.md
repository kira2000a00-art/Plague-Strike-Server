# Backend service-to-service request authentication

## Scope

This document specifies the authentication boundary for internal backend HTTP calls, including the matchmaking allocator calling the reservation issuance service. It is an authentication primitive, not a deployed HTTP endpoint or a complete network perimeter.

## Request signature

Each request is signed with HMAC-SHA-256 over this exact newline-delimited canonical message:

1. Version marker: `psz-service-request-v1`.
2. Key ID.
3. Uppercase HTTP method.
4. Exact origin-form request target, including its query string.
5. Unix timestamp in seconds.
6. Unique base64url nonce.
7. SHA-256 digest of the exact request body bytes.

The receiver validates the method and request target, key ID, timestamp window, nonce syntax, and signature. Signature comparison uses a constant-time byte comparison. The method, target, timestamp, nonce, and body digest are all covered by the signature. A body must be verified as the exact bytes received; do not parse and re-serialize JSON before verification.

## Authorization and key rotation

The receiving service owns the key registry. Each key ID maps to a secret, stable principal ID, and explicit permissions. The caller cannot choose its principal or permissions. The reservation issuer must require `reservation:issue`; keys for read-only or directory services must not receive that permission.

Deploy a random secret with at least 32 bytes of entropy through a secret manager or protected deployment environment. Never commit secrets, put them in a mobile/PC client, or reuse the admission JWT signing key. Rotation uses a new key ID: deploy the new key to the receiver, switch the caller, verify traffic, then remove the old key. During overlap, both keys map to the same stable principal so nonce replay protection spans rotation.

## Replay protection

The receiver claims each (principal ID, nonce) pair in a shared PostgreSQL table. The insert is atomic across backend instances. A duplicate unexpired nonce is rejected. The nonce expires after the request's timestamp acceptance window closes. If the nonce store is unavailable, authentication fails closed.

The table needs periodic cleanup of expired rows. Cleanup is operational maintenance; it must not be performed synchronously on every request. The unique primary key remains the replay barrier.

## Required integration order

1. Read the exact HTTP method, raw request target, and raw body bytes.
2. Authenticate the request with the configured required permission.
3. Only after authentication, resolve/validate the player's identity through a trusted platform-authentication/session service.
4. Obtain match and server allocation from the trusted allocator's server-side state, not from untrusted client fields.
5. Call `createReservationIssuer().issue()`.
6. Return the admission grant only to the authenticated game session that owns the account.

The service signature proves which backend service made the call; it does not by itself prove that a player identity in the body is authentic. Player identity must still be resolved by a trusted authentication adapter. Never expose this HMAC secret or signing operation to game clients.

## Not implemented by this change

- HTTP framework, route, TLS/mTLS deployment, network policy, or rate limiting.
- Steam/EOS authentication and session-to-account resolution.
- Matchmaking allocator and capacity/health validation.
- Production secret manager, key rotation automation, nonce cleanup job, monitoring, or incident response.
- UE Dedicated Server integration.

TLS is still required in deployment. HMAC request signing adds service identity, body integrity, authorization, and replay protection; it is not a replacement for transport encryption.
