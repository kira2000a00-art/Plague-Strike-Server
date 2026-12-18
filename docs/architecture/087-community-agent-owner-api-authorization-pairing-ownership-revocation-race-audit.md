# Community Agent Owner API Authorization, Pairing Ownership & Revocation Race Audit

**Status:** Source audit only; no implementation changes.
**Repository/ref:** `kira2000a00-art/Plague-Strike-Server` / `fix/community-agent-owner-api`
**Scope:** Authenticated owner identity, owner-scoped SQL predicates, pairing challenge ownership, challenge redemption/revocation races, credential revocation races, and relevant tests.
**Out of scope:** Runtime changes, SQL migrations, database execution, CI execution, deployment, and VPS validation.

## Executive findings

1. **Pairing challenge creation remains blocked by the missing Store method documented in audit 086.** The HTTP handler invokes `insertPairingChallenge`, but the complete PostgreSQL Store source has no implementation. Therefore the intended owner-bound challenge cannot currently be persisted through the production runtime. This audit does not repeat the full defect analysis; it evaluates the authorization model that surrounds the missing operation.
2. **Owner identity is correctly sourced from the authenticated session, not the request body.** Pairing creation passes `owner.accountId`; owner list/detail/command/credential lifecycle operations pass `session.accountId`. The corresponding Store SQL repeats owner predicates.
3. **Enrollment binds ownership to the database challenge row.** The Agent enrollment request supplies only the pairing secret, idempotency key, protocol version and client-generated credential. Store reads `account_id` and `server_label` from the matching challenge row and creates the child server using that stored owner. The caller cannot choose an arbitrary owner account through the enrollment body.
4. **There is no challenge list, owner revoke, or cancel route in the reviewed handler.** The table has `revoked_at`, but no reviewed Store method or HTTP route updates it. Consequently, a challenge cannot currently be explicitly cancelled by its owner through this API. Expiry and successful one-time redemption are the only lifecycle controls established by the reviewed runtime.
5. **The redemption transaction is serialized against other redemptions of the same challenge.** It selects the challenge row `FOR UPDATE`, checks unconsumed/unrevoked/unexpired state, creates server and credential, conditionally consumes the challenge, writes the immutable enrollment binding and audit event, then commits. Concurrent attempts using different idempotency keys should serialize on the challenge row; migration 069's unique `challenge_id` binding is additional protection.
6. **A challenge-revocation race is not implemented or tested.** Since there is no revoke operation, there is no actual revoke-vs-redeem transaction to verify. A future owner revoke must lock the same challenge row and enforce `account_id = authenticated account`; otherwise it could race redemption or permit cross-owner cancellation.
7. **Credential revocation is owner-scoped and server-row serialized.** Revoke/rotate lock the owner-matching, non-revoked `community_servers` row first, then update credential and cancel active commands under the same transaction. Agent heartbeat/poll/ACK/result paths also lock the parent server and recheck credential state where required. Existing tests cover ACK-vs-revoke and result-vs-revoke outcomes.
8. **There is a small response-consistency race on enrollment idempotency replay.** The prior-enrollment lookup joins the credential/server state but does not lock the server or credential. A concurrent owner revoke may commit after that SELECT snapshot, so an exact retry can return `existing` even though the credential is revoked immediately afterward. This does not reactivate the credential or bypass Agent authentication, but it can return a stale status. Consider a consistent lock/recheck policy if clients depend on this status as proof that the credential is still active.
9. **Owner list and detail have different revoked-server visibility.** List excludes `community_servers.revoked_at IS NOT NULL`; detail returns an owned server even if revoked and labels its credential status `revoked`. This may be intentional (active list vs historical detail), but the API contract should state it and tests should lock down the intended behavior.

## Sources inspected

- `src/community-agent-http-handler.ts` — owner authentication, pairing-create authorization, enrollment request fields, Agent credential authentication.
- `src/community-server-owner-http-handler.ts` — owner routes, authenticated session handling, CSRF/Origin checks, request-derived owner account, rate limits.
- `src/postgres-community-agent-store.ts` — full Store source; challenge redemption, owner list/detail, command creation, credential revoke/rotation, Agent authentication and server-first locking.
- `src/postgres-community-agent-owner.test.ts` — PostgreSQL integration test setup, enrollment concurrency, owner isolation, credential revoke races.
- `migrations/055_community_agent_control_plane.sql` — challenge ownership columns and lifecycle fields.
- `migrations/068_community_agent_credential_lifecycle.sql` — credential rotation idempotency.
- `migrations/069_community_agent_enrollment_recovery.sql` — unique challenge enrollment binding and restrictive foreign keys.
- `src/postgres-api-runtime.ts` — runtime wiring of one PostgreSQL Store instance into Agent and Owner handlers.

## Authorization trace

### Pairing creation

- Route: `POST /v1/community-agent/pairing-challenges`.
- `authenticateOwner` requires a valid authenticated session, valid account identifier, session binding secret and supported session transport.
- Cookie transport requires Origin and successful CSRF validation. Bearer transport follows the authenticated-session bearer contract.
- The handler derives `accountId` exclusively from `owner.accountId`; the JSON body accepts only `serverLabel`.
- The intended Store input includes that account ID, a generated challenge ID, code digest, label and expiry.
- The raw pairing code is returned once and is not part of the intended Store input.
- Current blocker: Store implementation of `insertPairingChallenge` is absent. Do not describe the creation route as operational until the method exists and a successful persistence test is run.

### Enrollment

- Route: `POST /v1/community-agent/enroll`; it is not an owner-session route. It authenticates possession of the pairing code by digest.
- The handler does not accept `accountId`, `ownerAccountId`, `communityServerId` or `serverLabel` from the Agent body.
- Store selects the challenge by digest and lifecycle state, then uses the persisted challenge's `account_id` and `server_label` to create the child `community_servers` row.
- This prevents an Agent from changing the owner by adding a forged owner field to the enrollment request.
- The challenge code is a bearer capability: anyone possessing it can attempt enrollment until it is consumed, revoked, or expired. The security boundary therefore depends on keeping the plaintext code private, short-lived, single-use, and returned only to the authenticated owner over HTTPS with no-store response headers.

### Owner server APIs

- `GET /v1/community-servers`: account ID comes from session; Store filters by `owner_account_id = $1`.
- `GET /v1/community-servers/{id}`: Store filters by both server ID and `owner_account_id = $2`.
- `POST /v1/community-servers/{id}/commands`: Store locks the server using both server ID and authenticated account ID before idempotency lookup or command insertion.
- Credential revoke/rotate routes pass the authenticated account ID to Store. Store locks the owner-matching server before changing credentials.
- Request bodies do not select the owner. Cross-owner server IDs resolve to not-found rather than revealing another owner's resource.
- Mutating cookie-session requests require Origin and CSRF validation. Read-only requests do not require CSRF. Origin, when present, must match the configured HTTPS allowlist.

## Pairing redemption and future revocation concurrency

### Existing redemption lock sequence

1. Begin transaction.
2. Acquire transaction-scoped advisory lock for enrollment idempotency key.
3. Check prior enrollment binding for exact retry/conflict/superseded outcome.
4. For a new enrollment, select matching challenge where `consumed_at IS NULL`, `revoked_at IS NULL`, and `expires_at > clock_timestamp()`, using `FOR UPDATE`.
5. Create owner-bound child server and credential.
6. Conditionally set `consumed_at` while rechecking unconsumed/unrevoked/unexpired predicates.
7. Insert immutable enrollment request binding; migration 069 makes `challenge_id` unique.
8. Insert `agent.enrolled` audit event and commit.

### Required design for owner cancellation

If owner cancellation is added:
- Require authenticated owner session and CSRF/Origin for cookie transport.
- Never accept account ID from body or query; use session account only.
- In one transaction, select the challenge by challenge ID and account ID with `FOR UPDATE`.
- Update `revoked_at` only when not consumed and not already revoked; write an owner-attributed audit event in the same transaction.
- Redemption and revocation must lock the same challenge row. If redemption wins, revoke must observe `consumed_at` and return a deterministic already-consumed/conflict result. If revoke wins, redemption must observe `revoked_at` and fail.
- Do not lock challenge rows after taking unrelated server/credential locks unless a global lock order is defined. Pairing challenge is a pre-server resource; keep the transaction narrow and avoid cross-resource lock cycles.
- Decide whether repeated revoke returns `already_revoked` and whether owner can inspect the challenge's terminal state without revealing the plaintext code.
- Audit the actor and outcome. Do not store or log the plaintext pairing code.

## Credential revocation race findings

- `revokeOwnedAgentCredential` locks the server row with predicates on server ID, authenticated owner ID and non-revoked server state.
- It revokes the active credential, cancels queued/delivered/accepted/running commands, appends per-command audit outcomes, appends credential-revoked audit, then commits.
- Queued commands are classified `not_started`; delivered/accepted/running commands are `execution_unknown`. The API does not claim the external process was actually stopped.
- Rotation uses the same server-first lock and cancels old commands before creating the new credential.
- Agent heartbeat locks the server, then rechecks the credential after acquiring the server lock. Poll/ACK/result paths were previously audited as using the same parent-first serialization boundary.
- The integration suite includes ACK-vs-revoke and result-vs-revoke races. The accepted race outcomes permit the Agent operation to win before revoke or observe not-found after revoke; the final state must be revoked and active commands cancelled.
- Repeated credential revoke returns `already_revoked`; it does not append a second credential-revoked event when no active credential was updated.

## Test coverage and gaps

Observed in `src/postgres-community-agent-owner.test.ts`:
- owner A cannot revoke or rotate owner B's server;
- credential rotation idempotency and conflicting retry;
- old credential rejected after rotation/revoke;
- ACK racing with credential revoke;
- result racing with credential revoke;
- cancelled command status/result code and audit counts are checked;
- concurrent rotations leave exactly one active credential.

Not established by reviewed tests:
- cross-owner pairing challenge read/revoke (no such API currently exists);
- pairing challenge create route authorization and durable persistence (creation Store method is absent);
- cookie-session CSRF/Origin behavior for each owner mutation route in an end-to-end HTTP test;
- enrollment request with forged owner/server fields is rejected by exact-key validation;
- explicit owner A vs owner B challenge-code possession behavior;
- challenge expiry boundary and redemption vs expiry race;
- owner challenge revoke vs Agent redemption race;
- enrollment idempotency replay racing with credential revoke and expected status semantics;
- list/detail revoked-server visibility contract;
- rate-limit exhaustion should not disclose whether another owner's server/challenge exists.

## Required corrective work (not performed)

1. Resolve audit 086's missing `insertPairingChallenge` implementation before claiming the pairing flow works.
2. Add owner-scoped challenge read/revoke only if the product requires cancellation/management. Use session-derived owner ID in SQL and row-lock serialization with redemption.
3. Add a deterministic PostgreSQL concurrency test for challenge revoke vs redemption using separate connections and barriers; assert one terminal outcome and consistent audit rows.
4. Add an enrollment-retry-vs-credential-revoke test and define whether a retry may return a stale `existing` response. If not, lock/recheck the parent server and credential in a documented order.
5. Define and test whether revoked servers remain addressable through detail while hidden from list.
6. Add HTTP integration tests for cross-owner IDs, cookie CSRF/Origin, bearer session behavior, exact request fields and response non-disclosure.
7. Keep all authorization checks in SQL as well as in the HTTP handler; never rely only on route-level checks.

## Verification boundary

- The relevant branch files and migration sources were fetched and inspected.
- No code or migration was changed.
- No PostgreSQL database was queried; no tests, typecheck, build, CI, deployment or VPS action was run.
- This is a source audit, not a security certification or runtime penetration test.
