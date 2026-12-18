# Community Agent Credential Authentication, Token Revocation & Race Audit

**Status:** Source audit only; no implementation changes.
**Repository/ref:** `kira2000a00-art/Plague-Strike-Server` / `fix/community-agent-owner-api`
**Scope:** v1 bearer token parsing, token entropy/digest storage, credential lookup, last-used update, revocation/rotation, operation-level revalidation, concurrency and tests.
**Out of scope:** Runtime changes, SQL migrations, live database queries, CI execution, deployment and VPS validation.

## Executive findings

1. **Credential tokens are high-entropy opaque bearer secrets.** The intended token format is `psza_` plus 32 cryptographically random bytes encoded as unpadded base64url (43 characters). Backend stores SHA-256 digest bytes, not plaintext. Enrollment and rotation accept client-generated tokens and never return the plaintext token from the Backend.
2. **Bearer parsing is strict and fail-closed.** Agent routes require an Authorization header matching exact `Bearer psza_<43 base64url chars>`; missing/malformed tokens receive 401. The current v1 implementation does not use DPoP or proof-of-possession. A stolen token remains a bearer credential until revoked.
3. **Authentication lookup updates `last_used_at` as part of a single SQL UPDATE ... FROM query.** It matches the token digest, credential-to-server relationship, and both credential/server non-revoked predicates. It returns only server and credential IDs. It does not explicitly lock the parent server row or start a multi-statement transaction.
4. **The later operation is the decisive authorization check.** Heartbeat and poll acquire the server row lock, then recheck the credential row is still active. ACK and result also lock the server first and recheck the credential before touching the command. Thus an authentication result obtained just before revocation does not, by itself, authorize a subsequent state-changing operation after revocation commits.
5. **Revocation and rotation serialize per server.** Owner revoke/rotate lock the non-revoked server row with both server ID and authenticated owner ID, then update credentials and cancel active commands in the same transaction. A partial unique index permits at most one active credential per server. Rotation inserts the new credential only after revoking the old one.
6. **Existing tests verify post-revocation rejection and ACK/result-vs-revoke races, but do not directly race `authenticateAgent()` against revoke/rotate.** Add a deterministic two-connection test to verify that a token authenticated concurrently with revocation cannot subsequently mutate heartbeat, poll, ACK or result state.
7. **Authentication is not a complete revocation barrier by itself.** Because `authenticateAgent()` and the later operation are separate database interactions, a request may pass initial token lookup immediately before revocation and then consume a credential-scoped rate-limit bucket. The subsequent Store operation should reject it after the server/credential recheck. This is expected two-stage behavior, but should be documented and tested.
8. **Rate limiting is keyed by credential ID for heartbeat/poll/ACK/result, not by token digest.** Revoked credentials can still cause a rate-limit row update after a successful initial lookup race, but cannot bypass the Store's active-credential recheck. The rate-limit bucket stores a peppered hash of the scope value, not the raw credential ID.
9. **Credential revocation does not revoke the community server record.** It revokes active credential rows and cancels commands; owner detail remains available and reports credential status `revoked`. The owner may rotate/re-enroll according to the current v1 server lifecycle.
10. **The v1 design is not the approved installation-scoped DPoP target.** Current credential binds to one `communityServerId`; v2 requires installation-scoped key-bound credentials and explicit child-server authorization. Do not extend v1 in place to emulate v2.

## Sources inspected

- `src/community-agent-http-handler.ts` — Authorization header parsing, token format, authentication flow, per-credential rate limiting and Agent routes.
- `src/postgres-community-agent-store.ts` — complete Store source; digest validation, `authenticateAgent`, heartbeat/poll/ACK/result credential rechecks, owner revoke and rotation transactions.
- `src/postgres-community-agent-owner.test.ts` — enrollment authentication, rotation idempotency, old-token rejection, owner revoke, ACK-vs-revoke and result-vs-revoke races, concurrent rotation.
- `migrations/055_community_agent_control_plane.sql` — credential digest, uniqueness and one-active-credential index.
- `migrations/056_community_agent_fencing_and_rate_limits.sql` — credential-scoped rate-limit schema.
- `migrations/068_community_agent_credential_lifecycle.sql` — rotation idempotency ledger and credential lifecycle rate-limit actions.
- `src/postgres-api-runtime.ts` — shared Store instance used by Agent and Owner handlers.

## Token format, entropy and storage

- Token regular expression: `^psza_[A-Za-z0-9_-]{43}$`.
- Generation uses `randomBytes(32).toString("base64url")`; 32 bytes = 256 bits of source entropy. Base64url encodes those bytes into 43 unpadded characters.
- Digest is SHA-256 over the exact UTF-8 token string; PostgreSQL stores the digest as 32-byte `BYTEA`.
- Migration 055 applies a unique constraint to `token_digest` and checks its length is exactly 32 bytes.
- Enrollment handler accepts a client-generated token, hashes it and passes only the digest to Store. Rotation does the same.
- The plaintext token is not recoverable from the database by design. The client must durably retain it before sending enrollment/rotation and retry with the same token if the response is uncertain.
- SHA-256 is appropriate for a uniformly random 256-bit secret; this is not a human password and does not need a password KDF. This conclusion depends on preserving cryptographically secure random generation and never allowing low-entropy caller-selected tokens.

## Authentication request path

1. Route is selected from the fixed v1 Agent route set; all Agent routes require POST and HTTPS.
2. `bearer()` accepts only exact `Bearer psza_...` syntax. No query-string or body token fallback exists.
3. `authenticateAgent()` validates token shape again and computes SHA-256.
4. Store executes one parameterized SQL statement:
   - UPDATE matching credential row's `last_used_at`;
   - join credential to its `community_servers` row;
   - require matching digest;
   - require credential `revoked_at IS NULL`;
   - require server `revoked_at IS NULL`;
   - return `community_server_id` and `credential_id`.
5. Missing/invalid token returns 401. Store/database failure returns 503.
6. Handler uses returned credential ID as the rate-limit scope for heartbeat/poll/ACK/result.
7. Each state-changing Store method then performs its own server/credential authorization checks inside its transaction.

The token itself is not logged or returned in the authentication result. The reviewed code does not establish a dedicated security-event audit record for each failed token attempt; request logging behavior outside these files was not assessed.

## Revocation and rotation semantics

### Owner revocation

- Owner route requires authenticated session. Cookie transport additionally requires an allowed Origin and valid CSRF token.
- Account ID is taken from the authenticated session, not the request body.
- Store begins a transaction and locks the server row using both server ID and owner account ID, requiring server not already revoked.
- Store marks every active credential for that server revoked.
- It cancels queued/delivered/accepted/running commands in the same transaction and writes command audit outcomes: queued is `not_started`; other active states are `execution_unknown`.
- It writes `agent.credential.revoked` audit only when an active credential was actually changed, then commits.
- Repeated revoke returns `already_revoked`. It does not restore a credential or re-open commands.
- Server row itself remains unrevoked, allowing owner detail to show the retained server record and revoked credential status.

### Rotation

- Owner route requires an idempotency key and client-generated replacement token.
- Store locks the owner-matching server row first, then checks the rotation idempotency ledger.
- Same idempotency key and same token digest returns `existing`; changed digest returns `conflict`; previously rotated credential now revoked returns `superseded`.
- A new rotation revokes the active credential, cancels active commands, inserts the new digest, records the idempotency binding and audit event, then commits.
- The partial unique index on active credentials prevents more than one active credential for a server.
- Existing tests show two concurrent rotations serialize and leave exactly one active credential.

## Concurrency analysis

### Why a request authenticated just before revoke should not mutate state afterward

- Initial authentication updates `last_used_at` on the credential row but does not hold a lock across the later HTTP handler call.
- Revoke/rotate lock the parent server first and then update credential rows.
- Heartbeat/poll lock the parent server, then issue a fresh credential-active SELECT after obtaining that lock.
- ACK/result lock the parent server, then check the exact credential ID is still active before selecting/updating the command.
- Therefore if revoke/rotate obtains and commits the server lock before the operation's transactional authorization check, that operation observes the credential as revoked and returns not-found. If the operation obtains the server lock first, it may complete before revocation; revocation then serializes after it and cancels any remaining active commands.
- This is a per-server serialization boundary, not instantaneous cancellation of an external process. A command already running can have an uncertain external outcome; Backend records `execution_unknown` rather than claiming it stopped.

### Race coverage currently present

- ACK vs credential revoke: the test allows ACK to win before revoke or observe not-found after revoke; revoke must complete and cancel the command.
- Result vs credential revoke: same allowed ordering; revoke must complete and cancel the command.
- Concurrent rotations: two different idempotency keys race; exactly one active credential remains.
- Old credential after rotation: ACK with old credential returns not-found.
- Old credential after revoke: authentication returns null and result operation returns not-found.
- These tests run in the PostgreSQL integration test when `DATABASE_URL` is configured; the audit did not execute them.

### Gaps

- No direct two-connection race test of `authenticateAgent(token)` vs revoke.
- No direct authentication-vs-rotation test.
- No test where initial authentication succeeds, revoke commits, and then heartbeat/poll/ACK/result begins; assert all state-changing operations reject the old identity.
- No deterministic assertion that a concurrent request which passes authentication but loses the later server-lock race cannot update heartbeat, deliver a command or write command audit.
- No token rotation lost-COMMIT-ack fault-injection test; idempotency behavior is covered for normal retry, but not uncertain commit acknowledgement.
- No explicit test that token plaintext never appears in SQL parameters, database rows, logs or error responses. Source indicates digest-only persistence, but logging outside inspected files remains unverified.
- No explicit rate-limit behavior test for an authentication/revocation race or for old credential scopes.
- No constant-time comparison is used at application level; token verification is database digest equality. Given high-entropy token and database-side equality, no source-based evidence of a practical timing oracle was identified, but no timing test was run.

## Required corrective work (not performed)

1. Add deterministic PostgreSQL concurrency tests for authenticate-vs-revoke and authenticate-vs-rotate using separate connections and barriers.
2. Include the two-stage case: authentication returns identity, owner revokes, then each operation (heartbeat, poll, ACK, result) attempts to use that identity and must be denied without mutating protected state.
3. Add a rotation lost-COMMIT-ack test: retry with same idempotency key and exact token must recover the same credential ID; changed token must conflict.
4. Keep operation-level credential revalidation. Do not rely on the initial `authenticateAgent` result as a long-lived authorization grant.
5. Consider returning a more explicit authentication context/version if future installation-level v2 introduces key rotation, but do not add speculative v1 complexity.
6. Keep tokens out of logs, telemetry, URLs, exception messages and support diagnostics. Add a redaction test at the HTTP/runtime boundary if request logging is introduced.
7. Implement v2 separately using installation-scoped proof-of-possession as specified by audits 080–083; bearer v1 should remain a compatibility path until an explicit migration/re-enrollment plan exists.

## Verification boundary

- Relevant branch files and migrations were fetched and inspected.
- No runtime code, tests, migrations, database, workflow, deployment or VPS was changed or exercised.
- No typecheck/build/test/CI result is claimed.
- This is a source-level audit, not a live penetration test or production security certification.
