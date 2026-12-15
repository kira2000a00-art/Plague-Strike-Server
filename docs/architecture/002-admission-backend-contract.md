# Admission backend contract — initial implementation boundary

**Status:** Domain orchestration and contract tests added. No JWT signing/verifier adapter or production reservation database is selected or implemented.

## Trust boundaries

1. A platform adapter authenticates the player and resolves the provider identity to a canonical `PSZAccountId`.
2. A grant verifier validates the JWS signature using a pinned algorithm and trusted key, validates protected `typ`, and returns the payload only after cryptographic verification.
3. The admission service validates the payload schema, issuer, audience, time window, account/provider identity, match, and server instance.
4. A shared `AdmissionStore` performs one atomic operation that verifies the current reservation and consumes both the reservation and unique `jti`.
5. The dedicated server admits the connection only after all prior steps succeed.

## Contract added

- `AdmissionGrantClaims`: issuer, audience, canonical account, unique grant ID, issue/not-before/expiry times, match, server instance, reservation, identity provider and provider subject, protocol version.
- `AuthenticatedPlayerIdentity`: canonical PSZ account plus identity established by the platform adapter.
- `AdmissionGrantVerifier`: cryptographic verification adapter; no JWT parsing is implemented in the orchestration layer.
- `AdmissionStore.consumeGrant`: atomic shared-store contract.
- `createAdmissionService`: provider-neutral admission orchestration with explicit fail-closed decisions.

## Important implementation boundary

The test fake uses an in-process Set and synchronous check-and-set. It demonstrates expected service behavior and concurrency semantics in a single Node process only. It is **not** a production replay store and does not prove cross-process or cross-region atomicity.

## Production transaction requirement

For PostgreSQL, implement `consumeGrant` as a database transaction. A possible transaction shape is:

1. Conditionally update the reservation row only when reservation ID, account ID, match ID, server instance ID all match; status is `reserved`; and reservation expiry is later than the transaction's current time.
2. Require exactly one updated row.
3. Insert the `jti` into a table with a database-level unique constraint on `jti`.
4. Commit only if both operations succeed. A uniqueness conflict or any failed condition rolls back the reservation update.

Conceptual schema constraints:

- `admission_reservations.reservation_id` PRIMARY KEY
- `admission_reservations.status` constrained to `reserved | consumed | cancelled | expired`
- `consumed_admission_grants.jti` PRIMARY KEY
- `consumed_admission_grants.reservation_id` UNIQUE if one reservation is permitted to admit exactly one player/session

The exact reservation lifecycle and reconnect policy must be decided before the SQL migration. A reconnect may require a new reservation/grant or an explicit session lease; it must not silently reuse an already consumed grant.

## Failure policy

Any invalid signature, unknown key, malformed claims, identity mismatch, wrong match/server, expired reservation, duplicate `jti`, verifier outage, or store outage results in rejection. Never fall back to anonymous admission.

## Tests added

- valid admission once
- replay rejection
- concurrent duplicate attempt: exactly one accepted by the in-process contract fake
- invalid token
- verifier unavailable
- oversized token
- malformed claims
- wrong issuer/audience
- expired grant
- excessive grant lifetime
- provider subject mismatch
- canonical account mismatch
- wrong match
- wrong server instance
- admission store unavailable
- expired reservation

## Not yet implemented

- JWT key generation, secure key custody, rotation, JWS signing, and production verification
- Steam/EOS/Apple/Google authentication adapters
- PostgreSQL or Redis schema/transaction adapter
- server allocation and reservation creation endpoint
- DTLS/TLS secure transport and UE 5.8 integration
- production deployment, monitoring, rate limits, and abuse controls

## References

- JOSE `jwtVerify` supports explicit issuer, audience, required claims, and algorithm allow-lists: https://github.com/panva/jose/blob/main/docs/jwt/verify/interfaces/JWTVerifyOptions.md
- JOSE application security policy leaves replay prevention, revocation, session binding, and authorization to the application: https://github.com/panva/jose/security/policy
- PostgreSQL `INSERT ... ON CONFLICT` and unique-index semantics: https://www.postgresql.org/docs/current/sql-insert.html
- PostgreSQL transaction isolation: https://www.postgresql.org/docs/current/transaction-iso.html

**Verification status:** TypeScript CI is the next gate. A passing CI validates compilation and contract tests only; it does not validate cryptographic integration or production database atomicity.