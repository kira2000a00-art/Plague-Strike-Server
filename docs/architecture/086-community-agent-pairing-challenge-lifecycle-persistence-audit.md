# Community Agent Pairing Challenge Lifecycle & Persistence Audit

**Status:** Source audit only; implementation remains blocked pending correction.
**Repository/ref:** `kira2000a00-art/Plague-Strike-Server` / `fix/community-agent-owner-api`
**Scope:** Pairing challenge creation, persistence, owner binding, expiry, one-time redemption, idempotency, revocation, rate limiting, and tests.
**Out of scope:** Runtime code changes, SQL migrations, database access, deployment, VPS validation, and CI execution.

## Executive findings

1. **Critical source-contract defect:** `src/community-agent-http-handler.ts` calls `dependencies.store.insertPairingChallenge(...)`, and the PostgreSQL integration test calls `store.insertPairingChallenge(...)`, but the complete fetched `PostgresCommunityAgentStore` class (891 lines) has no such method and contains no INSERT into `community_agent_pairing_challenges`. The runtime passes a concrete `PostgresCommunityAgentStore` instance to the handler. Unless an unreviewed type augmentation exists, this is a TypeScript build/typecheck blocker; at runtime the pairing-create route would attempt to call an undefined method and return the generic 503 response. **No typecheck was run**, so this is a source-established defect/suspected build failure, not a reported compiler result.
2. The pairing table and schema constraints exist in migration 055. The missing piece is the store persistence operation, not the table definition.
3. Code generation is cryptographically strong for an opaque one-time secret: 32 random bytes encoded base64url with a `pszp_` prefix; only SHA-256 hex digest is passed to persistence. The raw code is returned to the owner once in the create response.
4. Default lifetime is 600 seconds (10 minutes), configurable from 60 to 1800 seconds. Expiry is calculated using the API process clock, while redemption compares against PostgreSQL `clock_timestamp()`; clock skew can shorten or extend the effective lifetime.
5. Redemption has a sound transaction-level one-time-consumption shape: per-idempotency-key advisory lock, challenge row `FOR UPDATE`, server/credential/enrollment record creation, conditional challenge consumption, audit insert, and commit. Unique challenge binding and existing integration tests cover same-key retry, lost COMMIT acknowledgement, concurrent same-key redemption, and competing different-key redemption.
6. There is no owner-facing challenge list/revoke endpoint in the reviewed pairing handler. The schema has `revoked_at`, but the reviewed code has no challenge-revocation operation. Challenges therefore rely on one-time consumption or expiry; owner cancellation is not implemented in the inspected route/store.
7. Expired and consumed challenge rows are retained. Migration 055 adds an expiry index for unconsumed/unrevoked rows, but no cleanup/retention worker for pairing challenges was found in the reviewed Agent store or relevant maintenance source. This is not a functional blocker, but creates unbounded historical-row growth unless a retention policy is added.
8. Pairing-create rate limits are checked before code generation/persistence: account limit 3 and trusted-client limit 20 per configured rate-limit window. The code does not disclose the exact user-facing rate-limit window in the route; Store default is 60 seconds. Enrollment redemption has a trusted-client limit of 10 per window.

## Sources inspected

- `src/community-agent-http-handler.ts` — pairing-create route, owner authentication/CSRF, request validation, rate limiting, challenge generation, store call, enrollment route.
- `src/postgres-community-agent-store.ts` — complete Store class, pairing code generation, lifetime validation, redemption transaction, rate-limit persistence.
- `src/postgres-api-runtime.ts` — concrete Store construction and handler wiring.
- `src/community-agent-http-handler.test.ts` — route-level enrollment tests; no pairing-create route test present in this file.
- `src/postgres-community-agent-owner.test.ts` — PostgreSQL integration setup and pairing/enrollment cases.
- `migrations/055_community_agent_control_plane.sql` — pairing challenge table, constraints, indexes.
- `migrations/056_community_agent_fencing_and_rate_limits.sql` — owner/expiry lookup and rate-limit schema.
- `migrations/069_community_agent_enrollment_recovery.sql` — immutable enrollment idempotency bindings and foreign keys.
- `src/server.ts` — production runtime startup wiring.

## Current source behavior

### Creation request

- Route: `POST /v1/community-agent/pairing-challenges`.
- Requires an authenticated owner session. Cookie sessions additionally require Origin and CSRF validation; bearer sessions follow the existing authenticated-session contract.
- Requires exactly one JSON field, `serverLabel`; trims it, accepts 1–80 characters, and rejects control characters.
- Applies account-scoped `pairing_create` limit of 3 and trusted-client-scoped limit of 20 before generating the challenge.
- Calls `createPairingCode()`, then attempts to call `insertPairingChallenge()` with challenge UUID, SHA-256 digest, authenticated account ID, normalized label, and expiry.
- Intended response is HTTP 201 with `challengeId`, plaintext `pairingCode`, and `expiresAt`; response headers include `Cache-Control: no-store` and `Pragma: no-cache`.
- The raw code is not included in the persistence input. This is the correct storage direction, but persistence currently cannot complete because the method is absent from the fetched Store class.

### Secret generation and expiry

- Format: `pszp_` + 43-character base64url encoding of 32 cryptographically random bytes.
- Digest: SHA-256 over the exact UTF-8 pairing code, represented as lowercase hex in the application layer and stored as 32-byte `BYTEA`.
- Challenge ID: random UUID.
- Lifetime default: 600 seconds. Constructor accepts 60–1800 seconds.
- `expiresAt` is calculated with `new Date()` in the API process. Redemption uses PostgreSQL `clock_timestamp()`. Prefer calculating expiry in PostgreSQL at insertion (or explicitly define and monitor a trusted clock policy) so creation and redemption share one clock authority.
- The code format is validated by the enrollment HTTP handler; the database stores only the digest and does not independently validate the original textual prefix/encoding.

### Persistence schema

Migration 055 defines `community_agent_pairing_challenges` with:
- UUID primary key `challenge_id`;
- unique 32-byte `code_digest`;
- `account_id` and 1–80-character `server_label`;
- database-default `created_at`;
- required `expires_at`;
- nullable `consumed_at` and `revoked_at`;
- checks requiring expiry after creation and lifecycle timestamps not before creation;
- partial expiry index for unconsumed and unrevoked challenges.

Migration 056 adds a partial owner/creation-time index for unconsumed and unrevoked challenges. It does not add a challenge cleanup worker or a challenge-revocation API.

### Redemption and idempotency

- Route: `POST /v1/community-agent/enroll`.
- Requires exact body fields: protocol version string `"1"`, pairing code, UUID enrollment idempotency key, and client-generated Agent credential.
- The handler hashes the exact pairing code and credential; plaintext credential is not returned by the Backend.
- Store transaction first serializes requests sharing an idempotency key with `pg_advisory_xact_lock(hashtextextended(...))`.
- It checks a prior enrollment row before challenge lookup. Exact same code digest and token digest returns the original server/credential IDs while active; changed values return conflict; revoked credential/server returns superseded. This supports recovery after a successful commit whose HTTP acknowledgement was lost, even though the challenge is already consumed.
- For a new request, Store selects a matching, unconsumed, unrevoked, unexpired challenge `FOR UPDATE`.
- It creates the child server using the challenge's stored owner account and label, creates the credential digest row, conditionally marks the challenge consumed, inserts the enrollment idempotency binding, writes `agent.enrolled` audit, and commits.
- The challenge row lock plus conditional update and unique `challenge_id` in migration 069 prevent a challenge from being redeemed for two distinct enrollments.
- If the challenge is invalid/expired/consumed/revoked, the Store returns null and the handler responds with `PAIRING_CODE_INVALID_OR_EXPIRED`.

### Revocation and retention

- The schema includes `revoked_at`, but the reviewed Agent Store has no challenge revoke/list methods.
- The pairing-create route is the only reviewed owner challenge route; no owner cancel/revoke route was found in that handler.
- Expiry prevents future redemption but does not delete the row.
- No Agent pairing-challenge cleanup job was identified in the reviewed Store/maintenance sources. Retention and cleanup should be designed separately from functional expiry; do not delete challenges still referenced by immutable enrollment rows because migration 069 uses a restrictive foreign key.
- A future cleanup policy must preserve enrollment audit/recovery references and define whether expired, unconsumed challenges can be deleted after a retention interval. Do not add a broad cascade delete.

## Test coverage observed

The PostgreSQL integration test directly creates challenges through `store.createPairingCode()` and `store.insertPairingChallenge(...)`, then covers:
- same idempotency key and same values returning the original enrollment;
- same key with changed pairing/credential binding conflict;
- superseded enrollment retry after credential revocation;
- concurrent same-key redemption returning one enrolled and one existing result;
- lost COMMIT acknowledgement followed by exact retry recovering original IDs;
- two different idempotency keys racing for one challenge: exactly one enrollment and one null result.

Gaps in the reviewed tests:
- no route-level pairing-create success/failure test;
- no test that plaintext pairing code is absent from SQL parameters/storage and returned only once;
- no owner-isolation test for challenge retrieval/revocation (those operations are not implemented);
- no explicit expiry-boundary test, including API-vs-database clock skew;
- no explicit challenge revocation test;
- no cleanup/retention test;
- no test for challenge creation persistence failure or uncertain commit acknowledgement;
- no rate-limit boundary tests for account and client scopes;
- no test asserting that a pairing-create request cannot return 201 unless the challenge row is durably committed.

## Required corrective work (not performed)

1. Add a typed `insertPairingChallenge` Store contract and implementation, or remove the route and tests that call it. The intended product behavior requires implementation, not removal.
2. Persist challenge creation in a transaction and return success only after commit. Validate UUID, digest, owner account, normalized label, and expiry at the Store boundary.
3. Prefer database-derived expiry (`clock_timestamp() + lifetime`) and return the persisted timestamp; avoid cross-clock expiry ambiguity.
4. Add a route-level integration test that authenticates an owner, creates a challenge, verifies the one-time plaintext response, verifies only the digest is stored, and checks unauthorized/CSRF/rate-limit/persistence-failure behavior.
5. Add explicit expiry and concurrent creation/redemption tests using separate PostgreSQL connections.
6. Decide whether owners need list/revoke functionality. If yes, scope all reads/writes by authenticated account ID, use row locking for revoke-vs-redemption, audit the actor, and ensure revocation is atomic with redemption.
7. Define a retention policy compatible with migration 069's restrictive enrollment foreign key; implement bounded cleanup only after policy approval.
8. Run typecheck/build and the PostgreSQL 19 integration suite after implementation. Do not treat this source audit as proof that CI or tests pass.

## Verification boundary

- Branch source and listed migration/test files were fetched and inspected.
- The missing Store method is established by the complete fetched Store class and its direct call sites; **typecheck was not executed**, so no compiler output is claimed.
- No runtime code, tests, SQL migration, database, workflow, deployment, or VPS was changed or exercised.
- No CI result is claimed by this audit.
