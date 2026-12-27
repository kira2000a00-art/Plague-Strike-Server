# 057 — Durable Dedicated Server admission-credential rotation

## Status and scope

**Status: PARTIAL IMPLEMENTATION.** Migrations 057–061, the durable request API/store, inbox-to-operation worker, at-rest candidate protection, PSZH v1 binary envelope builder/verifier and PostgreSQL envelope persistence, PSZR v1 parser/verifier and lease-fenced receipt persistence, and the atomic registry-commit store method are authored on this branch. PSZR receipt-guard PostgreSQL 19 CI run #4880, atomic registry-commit CI #4891, and registry-commit database-guard CI #4894 passed type-check, production build, all tests and disposable-database backup/restore. PSZH v1 implementation passed run #4821 (type-check, production build, all tests, PostgreSQL 19 and backup/restore). The envelope component is not yet connected to an operation-phase delivery worker or live helper transport. VPS helper, enrollment runtime and end-to-end production integration remain `NOT IMPLEMENTED`. Applying migrations to an operational database, merging, deploying, or performing a production credential operation are not authorized.

This workflow applies only to the official Dedicated Server fleet. It does not rotate Community Agent bearer credentials, community-server credentials, heartbeat tokens, service-to-service HMAC keys, or player admission grants.

The initial process bootstrap remains governed by [036 — Dedicated Server process bootstrap and readiness](036-dedicated-server-process-bootstrap.md). Rotation is a separate durable workflow. The existing endpoint `POST /internal/servers/{serverInstanceId}/rotate-admission-credential` is a legacy direct registry mutation and is not a complete implementation of this protocol.

No operational database migration, merge, deployment, or production credential operation is authorized by this design document.

## Verified repository baseline

The design was checked against `main` at `04da1c6a6df0c30056512924701aff6dd377946d`.

| Existing component | Verified behavior | Rotation consequence |
|---|---|---|
| Migration 014 | Defines `server_instances`, lifecycle state, heartbeat token digest and player count. | This remains the authoritative server row. |
| Migration 022 | Adds `process_generation`, `admission_credential_hash` and issue timestamp; stores only the SHA-256 digest. | Registry remains the source of truth for the currently accepted generation and credential digest. |
| Migration 023 | Binds allocations and reservations to a process generation. | Rotation must not invalidate a generation still referenced by active allocations/reservations. |
| Migration 025 | Stores initial registration credentials as application-encrypted ciphertext in `server_registration_outbox`. | This is the initial registration handoff, not a reusable rotation journal. |
| Migration 026 | Stores provider provisioning intent and provider resource identity. | Provisioning lifecycle remains separate. |
| Migration 027 | Stores one bootstrap operation per provisioning operation, with delivery/start receipts and generation. | It is strictly initial bootstrap; do not extend it to repeated rotations. |
| Migrations 055–056 | Implement Community Agent pairing, bearer credentials, commands and Agent process-generation fencing. | These tables and credentials are not the official Dedicated Server helper trust domain. |
| Registry implementation | `rotateAdmissionCredential()` directly advances the registry generation and digest in a transaction, then returns the plaintext candidate. It requires an inactive server with no current players, active allocations/reservations or unresolved matches. | It does not stop/fence a process, stage a credential, activate it, start a process or persist the candidate for recovery. |
| HTTP handler | Exposes the direct rotation route under `server:credential:rotate`. A retry with a fresh service-auth nonce and the same candidate can recover the result only while the caller still has that candidate. | A lost response plus lost caller-side candidate is unrecoverable from the registry hash. |
| Bootstrap worker/provider | Supports initial credential delivery, process start and inspect; provider interface has no stop/fence or rotation-specific staged delivery contract. | Rotation needs its own worker and helper/provider contract. |

### Verified legacy implementation boundary

The following observations were checked against the current branch source, not inferred from the target design:

| Source | Current behavior | Consequence for durable rotation |
|---|---|---|
| `src/dedicated-server-registry.ts` — `rotateAdmissionCredential()` | Accepts a caller-supplied plaintext credential, locks `server_instances`, checks generation/status/player count, bootstrap readiness, active allocations/reservations and unresolved matches, then updates `process_generation`, `admission_credential_hash`, heartbeat sequence and issue timestamp in one transaction. | This is a guarded registry mutation, not a stop/fence → stage → commit → activate → start protocol. Registry acceptance moves to the new digest before any replacement credential is delivered or process is restarted. |
| `src/dedicated-server-control-http-handler.ts` — `parseCredentialRotation()` and `rotate_credential` branch | Accepts exactly `expectedProcessGeneration` and plaintext `admissionCredential`; returns the same plaintext credential in the HTTP response with `status: credential_rotated`. | The legacy API transports the secret in request/response bodies. The durable API must accept an operation identity and non-secret envelope metadata, never return the plaintext candidate. |
| `src/dedicated-server-registry.test.ts` | Tests same-candidate retry, generation increment, old-credential rejection, heartbeat sequence reset and busy conditions. | These tests validate direct registry semantics only. They do not simulate durable candidate recovery, worker leases, helper receipts, process fencing or secret activation. |
| `src/postgres-server-registration-store.ts` — `getBootstrapMaterial()` | Decrypts only the generation-1 registration-outbox payload and returns it only when its digest equals the current registry digest and the exact generation matches. | The existing bootstrap secret source cannot supply generation-2+ candidates. Reusing it for rotation would fail closed or deliver stale material. |
| `src/server-process-bootstrap-worker.ts` and `src/dedicated-server-process-bootstrap-provider.ts` | Worker has idempotent initial credential delivery, start and inspect operations; no rotation stop/fence or staged/activate methods. | A separate rotation worker and provider/helper contract are required; extending the initial bootstrap phase machine would conflate distinct lifecycles. |

**Contract conclusion:** the legacy endpoint's generation/digest transaction is atomic, but the overall process-and-secret lifecycle is not. A successful HTTP response proves only that the registry digest advanced; it does not prove that the old process was fenced, that the new credential reached the VPS, that systemd activated it, or that a replacement process became ready. The route's existing service permission `server:credential:rotate` is an authorization gate, not a durable operation protocol.

The safe migration path is additive first: introduce the durable operation API/store and worker behind a distinct internal contract, test its recovery behavior, then replace or disable the legacy direct mutation route only when the new path is complete. Do not change the legacy route or enable production rotation as part of this design-only stage.

| Migration runner | Sorts numbered migrations, checks immutable SHA-256 checksums and applies each migration inside its own transaction under a PostgreSQL advisory lock. | A future migration must be a new immutable numbered file and must not rewrite prior migrations. |

The verified baseline `main` inventory ends at `056_community_agent_fencing_and_rate_limits.sql`. This branch now adds migration 057 as an unexecuted draft; no existing migration was edited. The architecture document 057 is also maintained on this branch.

## Authority and trust boundaries

Three durable authorities have distinct responsibilities:

1. **`server_instances`** is authoritative for the active admission-credential digest, active `process_generation`, heartbeat sequence and server lifecycle state.
2. **`server_credential_rotation_operations`** is authoritative for the immutable candidate, encrypted recovery material, transition phase, lease and non-secret action receipts for one rotation.
3. **The VPS root helper's local journal** is authoritative for idempotent execution and receipts of local stop, stage, activation, start and inspection operations. A backend receipt alone cannot prove what the helper actually completed.

The following identities must remain separate:

- Backend worker encryption/decryption identity.
- Backend signing identity for delivery envelopes.
- VPS helper HPKE decryption identity.
- VPS helper Ed25519 signing identity used for enrollment proof and signed receipts.
- Community Agent bearer credential.
- Dedicated Server admission credential.
- Dedicated Server heartbeat bearer.

The Community Agent must not receive the Dedicated Server admission secret, the helper private keys, access to TPM2 key operations, or an arbitrary credential-decryption interface. Ordinary `community_server_commands.parameters` are not a secret transport.

The Dedicated Server process receives only its own admission credential through the systemd credential mechanism. The helper does not expose plaintext credential values through its API, command-line arguments, environment variables, logs, audit events or receipts.

## Durable database contract and migration 057 design

**Migration file:** `migrations/057_server_credential_rotation_and_helper_enrollment.sql`. The SQL file is authored on this branch and has passed the repository's PostgreSQL 19 CI integration test (run #4738, commit `722cd46`). It has not been applied to an operational database. This migration creates the enrollment trust records as well as the rotation operation table: rotation cannot pin or verify helper keys if the backend has nowhere durable to store enrolled public keys.

### Relationship to existing schema

The table references `server_instances(server_instance_id)` as UUID with `ON DELETE RESTRICT`. It does not alter `server_instances`, `server_process_bootstrap_operations`, `server_registration_outbox`, or `provider_provisioning_operations`.

Existing conventions to preserve:

- `server_instances.process_generation` is `BIGINT NOT NULL DEFAULT 0`; generation arithmetic must remain within signed PostgreSQL BIGINT range.
- `server_instances.admission_credential_hash` is `CHAR(64)`, lowercase SHA-256 hex, with a unique partial index for active hashes.
- Existing durable workers use `status`, `attempts`, `failure_attempts`, `available_at`, `worker_id`, `locked_by`, `locked_until`, `last_error_code`, `created_at` and `updated_at`.
- Existing migration runner applies each numbered SQL file in its own transaction under a PostgreSQL advisory lock and rejects changed checksums. Migration 057 must be additive and immutable after it is applied.

### Proposed table columns

Create three related tables in migration 057: `server_credential_helper_enrollment_tokens`, `server_credential_helper_keys`, and `server_credential_rotation_operations`. The first two are required because the current schema has no verified storage for single-use VPS helper enrollment challenges or the helper's public-key history. Do not reuse Community Agent pairing tables or bearer credentials.

| Column | Type / rule | Purpose |
|---|---|---|
| `operation_id` | `UUID PRIMARY KEY` | Stable idempotency identity created before first request. |
| `server_instance_id` | `UUID NOT NULL REFERENCES server_instances ON DELETE RESTRICT` | Target official Dedicated Server. |
| `expected_process_generation` | `BIGINT NOT NULL CHECK (>= 0)` | Generation observed before rotation. |
| `target_process_generation` | `BIGINT NOT NULL CHECK (>= 1)` | Must equal expected + 1. |
| `admission_credential_hash` | `CHAR(64) NOT NULL`, lowercase SHA-256 hex | Digest to activate at registry commit. |
| `candidate_ciphertext` | `BYTEA NOT NULL CHECK (octet_length > 0)` | AES-256-GCM encrypted candidate credential. |
| `wrapped_dek` | `BYTEA NOT NULL CHECK (octet_length > 0)` | Per-operation DEK wrapped by the operational KEK. |
| `encryption_key_id` | `TEXT NOT NULL`, bounded identifier | KEK lookup/version identity; never the key itself. |
| `encryption_version` | `SMALLINT NOT NULL CHECK (> 0)` | At-rest envelope format version. |
| `recipient_helper_key_id` | `TEXT NOT NULL`, bounded identifier | Exact enrolled helper HPKE recipient key pinned to this operation. |
| `recipient_helper_key_purpose` | `TEXT NOT NULL DEFAULT 'hpke_x25519' CHECK (= 'hpke_x25519')` | Purpose discriminator for the composite helper-key foreign key. |
| `helper_signing_key_id` | `TEXT NOT NULL`, bounded identifier | Helper identity expected to sign receipts. |
| `helper_signing_key_purpose` | `TEXT NOT NULL DEFAULT 'receipt_ed25519' CHECK (= 'receipt_ed25519')` | Purpose discriminator for the composite helper-key foreign key. |
| `phase` | `TEXT NOT NULL` with fixed CHECK set | Last durably completed protocol phase. |
| `status` | `TEXT NOT NULL` with fixed CHECK set | Queue/operator lifecycle, separate from protocol phase. |
| `attempts`, `failure_attempts` | `INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)` | Claim and failed-attempt counters. |
| `available_at` | `TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()` | Earliest retry/claim time. |
| `worker_id`, `locked_by` | `UUID` nullable | Worker identity and unguessable lease token. |
| `locked_until` | `TIMESTAMPTZ` nullable | Lease expiry. |
| `lease_epoch` | `BIGINT NOT NULL DEFAULT 0 CHECK (>= 0)` | Monotonic fencing counter incremented on every claim/takeover. |
| `process_fenced_receipt_id` | bounded `TEXT` nullable | Opaque helper receipt identity. |
| `process_fenced_receipt_digest` | `CHAR(64)` nullable, lowercase hex | Digest of canonical signed receipt. |
| `process_fenced_receipt_sequence` | `BIGINT` nullable, >= 0 | Per-operation helper journal sequence. |
| `secrets_staged_receipt_id` | bounded `TEXT` nullable | Durable stage receipt identity. |
| `secrets_staged_receipt_digest` | `CHAR(64)` nullable, lowercase hex | Digest of canonical signed receipt. |
| `secrets_staged_receipt_sequence` | `BIGINT` nullable, >= 0 | Helper journal sequence. |
| `credential_activated_receipt_id` | bounded `TEXT` nullable | Activation receipt identity. |
| `credential_activated_receipt_digest` | `CHAR(64)` nullable, lowercase hex | Digest of canonical signed receipt. |
| `credential_activated_receipt_sequence` | `BIGINT` nullable, >= 0 | Helper journal sequence. |
| `start_requested_receipt_id` | bounded `TEXT` nullable | Start receipt identity. |
| `start_requested_receipt_digest` | `CHAR(64)` nullable, lowercase hex | Digest of canonical signed receipt. |
| `start_requested_receipt_sequence` | `BIGINT` nullable, >= 0 | Helper journal sequence. |
| `last_error_code` | bounded lowercase identifier nullable | Sanitized machine-readable failure code only. |
| `created_at`, `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()` | Record timestamps. |
| `ready_at` | `TIMESTAMPTZ` nullable | Set only when phase/status become ready. |
| `dead_lettered_at` | `TIMESTAMPTZ` nullable | Set only for dead-letter state. |
| `recovery_required_at` | `TIMESTAMPTZ` nullable | Set only for recovery-required state. |
| `cancelled_at` | `TIMESTAMPTZ` nullable | Set only for safe pre-fence cancellation. |

The receipt columns store receipt identifiers, digests and sequence numbers, not plaintext secrets or arbitrary helper response JSON. The service must verify the signed canonical receipt against the pinned helper key before writing these values. The database checks receipt shape and immutability, but does not cryptographically verify receipt signatures. The exact canonical receipt format and signature input are protocol implementation prerequisites.



**PostgreSQL 19 execution status:** the repository's push-triggered CI run #4738 for commit `722cd46` completed successfully on 2026-12-27: PostgreSQL 19 startup/version verification, dependency installation, type-check, production build, all tests, and disposable-database backup/restore passed. The migration runner applied the numbered migrations to the disposable CI database, exercised migration 057 constraints/triggers inside a rollback-only fixture transaction, and reran the migration set to verify idempotent migration history. This is CI evidence only; it does not mean migration 057 has been applied to an operational database. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52095059153`.

**Current branch implementation status:** the SQL migration file and PostgreSQL integration test are authored. CI run #4738 on commit `722cd46` successfully exercised the migration against disposable PostgreSQL 19. Covered cases include schema creation, active helper-key requirements, rejection of invalid helper-key lifecycle transitions, stale process-generation rejection, one-open-enrollment-token and one-use nonce constraints, immutable public keys and operation candidate/receipt fields, per-server unresolved-operation uniqueness, phase monotonicity including skipped phases, lease invariants, cancellation finality, and migration-runner checksum/idempotency behavior. The test fixture transaction is rolled back. This does not verify application-level enrollment cryptography, HPKE/AES-GCM envelope handling, worker concurrency, helper journaling, or real systemd credential activation; those remain unimplemented/unverified. No operational database was queried or modified.

### Helper enrollment tables

**`server_credential_helper_enrollment_tokens`** — one-time server-bound enrollment challenge:

- `enrollment_id UUID PRIMARY KEY`.
- `server_instance_id UUID NOT NULL REFERENCES server_instances ON DELETE RESTRICT`.
- `token_hash CHAR(64) NOT NULL UNIQUE` with lowercase SHA-256 CHECK; the raw token is returned once and never stored.
- `challenge_nonce_hash CHAR(64) NOT NULL UNIQUE` with the same digest CHECK; challenge nonce is globally one-use and never stored in plaintext.
- `expires_at TIMESTAMPTZ NOT NULL`, `consumed_at TIMESTAMPTZ`, `revoked_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()`.
- CHECK that `consumed_at` and `revoked_at` cannot both be non-null, and `expires_at > created_at`.
- Partial unique index on `server_instance_id` for unconsumed/unrevoked tokens; a separate partial expiry index supports cleanup. Unique token and challenge-nonce hashes prevent replay.
- Token consumption and insertion of the pending public keys happen in one transaction after token, challenge, signature and proof-of-possession validation. Concurrent redemption must consume exactly once.

**`server_credential_helper_keys`** — public-key history for the root helper, separate from Community Agent credentials:

- `server_instance_id UUID NOT NULL REFERENCES server_instances ON DELETE RESTRICT`.
- `key_id TEXT NOT NULL` bounded identifier; `key_purpose TEXT NOT NULL CHECK IN ('hpke_x25519', 'receipt_ed25519')`.
- `algorithm TEXT NOT NULL` constrained to the exact algorithm allowed for the purpose.
- `public_key BYTEA NOT NULL` with exact length validation for the selected algorithm; private keys are never stored.
- `public_key_sha256 CHAR(64) NOT NULL` lowercase hex fingerprint.
- `status TEXT NOT NULL CHECK IN ('pending', 'active', 'retired', 'revoked')`.
- `created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()`, plus nullable `activated_at`, `retired_at`, `revoked_at`.
- Composite primary key `(server_instance_id, key_id, key_purpose)`; CHECK that lifecycle timestamps match the status.
- Partial unique index on `(server_instance_id, key_purpose)` where status is `active`: at most one active HPKE key and one active receipt-signing key per server. Enrollment must not complete until both purposes have one active key.
- Index on `(server_instance_id, status, key_purpose)` for enrollment and rotation lookup.
- Key replacement inserts new pending keys, verifies proof of possession and test delivery, activates new keys and retires old keys transactionally. Do not overwrite key rows; preserve key history.

The rotation operation table must pin the exact `recipient_helper_key_id` and `helper_signing_key_id` used when the operation is prepared. Include `recipient_helper_key_purpose` fixed to `hpke_x25519` and `helper_signing_key_purpose` fixed to `receipt_ed25519`, with composite foreign keys `(server_instance_id, recipient_helper_key_id, recipient_helper_key_purpose)` and `(server_instance_id, helper_signing_key_id, helper_signing_key_purpose)` to `server_credential_helper_keys(server_instance_id, key_id, key_purpose)`. This prevents an operation from silently following a later key replacement. Before registry commit, the worker must reject a pinned key that has been revoked; retired keys may be accepted only for an already prepared operation under an explicit rotation policy.

The partial unique index treats every unconsumed, unrevoked token as open, including one whose expiry time has passed. Before issuing a replacement token, the enrollment transaction must lock the server's open-token row, mark any expired token revoked, then insert the new token. This avoids relying on a time-dependent partial-index predicate.

Enrollment challenges are one-use and time-bound. The backend must not mark a key active merely because an Agent reports it; activation requires cryptographic proof of possession by the helper and successful test-envelope round trip.

### Separate protocol phase from queue status

Do not encode `retry_wait` or `dead_letter` as protocol phases. Doing so would erase the last completed external action and make recovery ambiguous. Use two independent fields.

Allowed `phase` values, in strictly monotonic order:

1. `prepared`
2. `process_fenced`
3. `secrets_staged`
4. `registry_committed`
5. `credential_activated`
6. `start_requested`
7. `ready`

Allowed `status` values:

- `pending` — eligible for initial claim.
- `processing` — held by a worker with a valid lease.
- `retry_wait` — temporary failure; resume from the stored phase after `available_at`.
- `dead_letter` — automatic retry stopped; operation continues to reserve the server.
- `recovery_required` — automatic progress is unsafe; operation continues to reserve the server.
- `ready` — successful terminal state; requires phase `ready`.
- `cancelled` — permitted only while phase is `prepared`, before any stop/fence side effect.

A dead-letter or recovery-required operation must block a new rotation for that server. It cannot silently release the unique active-operation slot.

### Required CHECK constraints

A `BEFORE INSERT` guard on rotation operations locks the target `server_instances` row, requires the submitted expected process generation to equal the registry's current generation, and takes share locks while confirming both referenced helper keys are active. This closes the stale-generation and concurrent key-retirement window at operation creation. The application must still revalidate lifecycle and helper receipts while processing; this insert guard is not a substitute for worker-side checks.

The authored migration also includes narrow update guards:
- Enrollment token identity, token hash, challenge nonce hash, server binding and expiry cannot be rewritten. An open token can transition once to consumed or revoked; a terminal token cannot be changed.
- Helper key identity and public-key bytes are immutable. Key lifecycle transitions are one-way: pending to active/revoked, active to retired/revoked, and retired to revoked.
- A rotation operation in ready or cancelled state cannot be reopened. A phase-ready row must also have status ready and ready_at set.

The authored migration includes named CHECK constraints for:

1. Generation arithmetic: expected generation is less than BIGINT max and target equals expected + 1.
2. Credential digest and receipt digest: exactly 64 lowercase hexadecimal characters.
3. Non-empty encrypted payload and wrapped DEK.
4. Bounded identifier formats and lengths for key IDs, receipt IDs and error codes.
5. Valid phase and status enumerations.
6. Lease consistency: `status = 'processing'` if and only if `worker_id`, `locked_by` and `locked_until` are all non-null; for every other status all three are null.
7. Phase/receipt consistency:
   - `prepared`: no action receipts.
   - `process_fenced`: process-fenced receipt required; later receipts absent.
   - `secrets_staged`: process-fenced and staged receipts required; later receipts absent.
   - `registry_committed`: process-fenced and staged receipts required; activation/start receipts absent.
   - `credential_activated`: process-fenced, staged and activation receipts required; start receipt absent.
   - `start_requested`: process-fenced, staged, activation and start receipts required.
   - `ready`: all four receipts and `ready_at` required.
   Each receipt triplet (ID, digest, sequence) must be either wholly null or wholly non-null.
8. Receipt sequence monotonicity: each later receipt sequence must be greater than the preceding receipt sequence.
9. Status/timestamp consistency: `ready` iff phase is `ready` and `ready_at` is non-null; `dead_letter` iff `dead_lettered_at` is non-null; `recovery_required` iff `recovery_required_at` is non-null; `cancelled` iff `cancelled_at` is non-null and phase is `prepared`. Other states must not carry those terminal timestamps.

A CHECK constraint cannot enforce immutable values across UPDATEs or monotonic transitions across successive rows. Implement a small database trigger that rejects changes to operation identity, server ID, generations, credential digest, ciphertext, wrapped DEK, encryption metadata and pinned helper key IDs after INSERT. The trigger must also reject phase regression and illegal phase jumps. It must not update `server_instances`, call external systems or bypass the explicit registry-commit transaction. The store still uses guarded `UPDATE ... WHERE phase = $expected AND locked_by = $lease_token AND lease_epoch = $expected_epoch` predicates; trigger checks are defense in depth, not a replacement for transaction logic.

### Required indexes and uniqueness

- `UNIQUE (server_instance_id, target_process_generation)` — no two rotation operations can claim the same generation.
- Partial unique index on `server_instance_id` for statuses `pending`, `processing`, `retry_wait`, `dead_letter` and `recovery_required`. This enforces one unresolved rotation and deliberately keeps stuck operations blocking new ones.
- Claim index on `(available_at, created_at)` for `pending` and `retry_wait`.
- Expired-lease index on `(locked_until, created_at)` for `processing`.
- History index on `(server_instance_id, created_at DESC)`.

Do not add a unique index on candidate digest: the existing unique active-digest index on `server_instances` is the final collision guard, and an operation's candidate digest is not an active credential until registry commit.

### Transactional behavior required from the store

**Create operation:** generate operation ID and candidate once; calculate SHA-256; encrypt candidate and wrap the DEK; pin currently enrolled helper key IDs; insert phase `prepared` and status `pending`. A repeated caller idempotency key must resolve to the existing operation, not create a new candidate. The operation ID therefore must be the caller-visible idempotency key or be protected by a separate unique idempotency-key column. The implementation must choose one model before SQL is written; preferred model is caller-supplied `operation_id` as the idempotency key.

**Creation-authority decision — selected design:** use a separate durable request inbox, consumed only by Credential Worker. The API process persists the caller's intent and never generates a credential, decrypts a DEK, or receives Operational KEK access. The worker generates the candidate, computes its digest, encrypts it and inserts the fully prepared operation row.

The request inbox is an additive schema change in a new migration **058**, not a rewrite of migration 057. This preserves migration 057's reviewed checksum and keeps request ingress distinct from the rotation execution state machine.

#### Request inbox contract (migration 058 design)

Proposed table: `server_credential_rotation_requests`.

| Column | Contract |
|---|---|
| `operation_id UUID PRIMARY KEY` | Caller-supplied idempotency key; reused unchanged as the operation ID in `server_credential_rotation_operations`. |
| `server_instance_id UUID NOT NULL` | FK to `server_instances`, delete restricted. |
| `expected_process_generation BIGINT NOT NULL` | Caller precondition; worker rechecks it under lock before operation creation. |
| `status` | `pending`, `processing`, `retry_wait`, `accepted`, `rejected`, `dead_letter`, `cancelled`. |
| `attempts`, `available_at` | Bounded retry scheduling and claim ordering. |
| `worker_id`, `locked_by`, `locked_until`, `lease_epoch` | Worker lease and fencing; lease fields exist iff status is `processing`. |
| `last_error_code` | Bounded non-secret machine-readable reason; no exception text or secret material. |
| `created_at`, `updated_at`, `accepted_at`, `rejected_at`, `cancelled_at` | Lifecycle timestamps with status consistency checks. |

The API uses a new additive route, `POST /internal/servers/{serverInstanceId}/credential-rotation-requests`, protected by the existing `server:credential:rotate` permission. Request body is exactly `operationId` and `expectedProcessGeneration`; it contains no credential. A successful first insert returns `202 Accepted` with the operation ID and queued state. A retry with the same operation ID and identical server/generation returns the existing request or operation state. Reusing the ID with a different server or generation returns `409 IDEMPOTENCY_KEY_CONFLICT`. Idempotency lookup must check both the inbox and the operation table so the key remains bound after inbox-retention cleanup. A different operation ID for the same server while another request or rotation is unresolved returns `409 ROTATION_ALREADY_PENDING`.

API insert and idempotency resolution occur in one PostgreSQL transaction. The API may check that the server exists and that the expected generation is current for early feedback, but that check is advisory only: the worker must repeat the authoritative generation, lifecycle, active-helper-key and unresolved-operation checks while holding relevant row locks before inserting the operation. The legacy direct mutation route remains separate during rollout; disable it only after the new route is deployed, observed and proven.

#### Durable API ingress contract

The API exposes the additive route:

`POST /internal/servers/{serverInstanceId}/credential-rotation-requests`

Authorization is the existing service HMAC permission `server:credential:rotate`. The strict JSON body contains exactly `operationId` (UUID) and `expectedProcessGeneration` (non-negative safe integer). It must never contain a plaintext credential, ciphertext, wrapped DEK, helper key, or candidate digest.

The route delegates to `PostgresServerCredentialRotationRequestStore`. The store opens one transaction, locks `server_instances` first, resolves the caller-supplied idempotency key against the inbox and operation table, validates the observed generation for a new key, checks for an unresolved operation, inserts the inbox row, and commits. The migration's insert trigger repeats the generation and unresolved-operation checks under the same server-row lock. The API transaction does not generate a candidate or create a rotation operation.

Responses:
- `202` with `status: queued` for a newly inserted request.
- `202` with the existing request/operation state for an exact idempotent retry; no secret material is returned.
- `404 SERVER_NOT_FOUND` for an unknown server.
- `409 SERVER_PROCESS_GENERATION_CONFLICT` for a stale generation.
- `409 IDEMPOTENCY_KEY_CONFLICT` when an operation ID is reused with a different server or expected generation.
- `409 ROTATION_ALREADY_PENDING` when another unresolved request/operation already owns the server.
- `400 INVALID_REQUEST_BODY` for extra fields, malformed UUIDs or invalid generation values.

The handler is wired into the PostgreSQL API runtime. The legacy direct-rotation endpoint remains separate and unchanged; the new route only queues intent and does not perform rotation. API handler tests cover strict body parsing, the permission gate, queue acceptance, idempotent state retrieval and conflict mapping. PostgreSQL integration tests exercise the store's idempotency, generation and single-flight behavior.

#### Migration 058 database enforcement

Migration `058_server_credential_rotation_requests.sql` implements this inbox contract additively. Its database guards enforce:

- One unresolved inbox request per server, plus rejection when an unresolved operation already exists.
- Current-generation validation while locking the `server_instances` row; request admission and operation creation serialize on that same row.
- Immutable request identity (`operation_id`, server and expected generation) and final `accepted`, `rejected` and `cancelled` states.
- A claim must increment both attempt count and lease epoch; an in-place processing lease takeover requires the old lease to have expired and a new epoch/token.
- An operation row must have a matching, currently leased `processing` inbox request; the operation ID has a restrictive foreign key to the inbox row.
- The inbox cannot become `accepted` until the matching operation exists, and cannot be cancelled after operation creation.
- Request idempotency tombstones cannot be deleted or truncated.

The migration and its PostgreSQL integration tests passed CI run [#4761](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52096339878), including type-check, production build, full test suite, and disposable PostgreSQL 19 backup/restore. The API/store implementation and PostgreSQL idempotency tests passed CI run [#4778](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52097091591). This validates schema, trigger, API contract and store behavior in CI; it does not validate a live production workload, worker, helper, or operational database rollout.

#### Credential Rotation Worker — inbox-to-operation implementation

The first worker stage is implemented as a separate process entrypoint, `worker:credential-rotation`. It has no provider adapter, VPS helper client, systemd integration, or registry mutation capability. Its only successful side effect is the atomic creation of a `prepared` rotation operation and transition of its matching inbox request to `accepted`.

Implementation components:
- `PostgresServerCredentialRotationWorkerStore`: claims eligible inbox rows with `FOR UPDATE SKIP LOCKED`, fresh UUID lease tokens, incremented attempts and monotonic lease epochs. Expired processing leases are reclaimed only after PostgreSQL reports expiry.
- `server-credential-rotation-protector.ts`: generates a `pszproc_` candidate, computes SHA-256, encrypts it using a fresh random 256-bit per-operation DEK and AES-256-GCM, then wraps that DEK with a dedicated 256-bit Operational KEK using AES-256-GCM. Both envelopes bind operation ID, server ID, target generation and purpose as AAD. Ciphertext format is nonce (12 bytes) + tag (16 bytes) + encrypted bytes.
- Handoff transaction lock order is `server_instances` → inbox request → active helper-key rows. It validates the current lease token/epoch using PostgreSQL time, expected process generation, server lifecycle/player count, initial bootstrap readiness, active allocations/reservations/unresolved matches and both active helper public keys. It inserts the operation and accepts the request in the same transaction.
- Transient busy/bootstrap/key-enrollment conditions go to bounded `retry_wait`, then `dead_letter` at the configured attempt limit. Terminated servers and stale/exhausted generations are rejected. A stale worker lease cannot create an operation.
- The worker never sends the candidate to a helper, never fences or starts a process, and never updates `server_instances.process_generation`. Expired leases that have already exhausted the configured attempt budget are moved to `dead_letter` during claim; stale lease epochs cannot be used for handoff.

Worker-only environment:
- `SERVER_CREDENTIAL_ROTATION_OPERATIONAL_KEK_BASE64`: canonical Base64 for exactly 32 random bytes. It must be a dedicated key, distinct from the registration and admission-token encryption keys, and provisioned only to this worker.
- `SERVER_CREDENTIAL_ROTATION_ENCRYPTION_KEY_ID`: stable key identifier stored with the wrapped DEK.
- Worker pool, poll, batch, lease and max-attempt bounds are documented in `.env.example`.

The worker's integration test exercises lease expiry and takeover, stale-lease rejection, helper-key selection, operation/request atomic handoff, encrypted material persistence, and terminal idempotency against PostgreSQL 19. Crypto tests decrypt both envelopes using the exact AAD context and verify that changing the bound generation fails authentication.

#### Worker claim and atomic handoff

1. Worker claims `pending`/`retry_wait` requests, or expired `processing` leases, using `FOR UPDATE SKIP LOCKED`; it increments `lease_epoch` and sets a fresh `locked_by` token.
2. Worker generates a candidate in memory, computes SHA-256, encrypts with a fresh per-operation DEK, wraps the DEK using the worker-only Operational KEK, and selects/pins currently active helper public-key IDs. No external helper call occurs at this stage.
3. In one short transaction, worker locks rows in the global order `server_instances` → request row → helper-key rows; verifies the current lease token/epoch, expected generation, server eligibility, absence of another unresolved request/operation, and active helper keys; inserts `server_credential_rotation_operations` with the same `operation_id`; then marks the inbox request `accepted` and clears its lease. The operation insert and inbox acceptance either both commit or both roll back.
4. Only after that transaction commits may the rotation worker claim the operation and perform process fencing or any helper/network side effect.
5. If the transaction fails or the worker crashes before commit, no candidate has been externally exposed and no operation row exists; the request can be retried and a fresh in-memory candidate generated. If commit succeeds but the response is lost, the unique operation ID and `accepted` inbox row make the retry resolve to the already-created operation; no second candidate is generated or inserted.

The inbox needs a partial unique index allowing at most one unresolved request per server (`pending`, `processing`, `retry_wait`, `dead_letter`), and `dead_letter` deliberately blocks new rotation until an explicit operator retry or operator cancellation. Cancellation is permitted only before an operation row exists and while no worker lease is active; the cancellation transaction must lock the request and prove that no matching operation exists. `accepted`, `rejected` and `cancelled` are terminal inbox states; accepted work is governed by the operation table's unresolved-operation index. A trigger must make request identity fields immutable and reject updates after a terminal state, except that terminal metadata is retained for cleanup. A permanently invalid generation or server state becomes `rejected`, not an endlessly retried request. Transient DB/worker failures use bounded exponential backoff and then `dead_letter`. Operator retry must revalidate all preconditions; it must not mutate the original operation ID or candidate.

No plaintext candidate, ciphertext envelope, wrapped DEK, private key, or raw exception text is stored in the inbox. The inbox row is also the idempotency ledger: its `operation_id`, `server_instance_id` and `expected_process_generation` binding must not be deleted merely because the diagnostic retention period expires. A future retention job may scrub bounded error/lease diagnostics on terminal rows after the approved retention window, but it must preserve this minimal identity tombstone indefinitely unless a separate tombstone table with equivalent uniqueness and lookup semantics is introduced. Never cascade-delete operation rows. The previously proposed 90-day full-row deletion is rejected because rejected/cancelled requests have no corresponding operation row to preserve the idempotency binding.

**Claim:** atomically claim eligible `pending`/`retry_wait` rows using `FOR UPDATE SKIP LOCKED`, set `status='processing'`, lease fields, increment `lease_epoch` and `attempts`. Expired `processing` rows are reclaimable only after lease expiry, with a new `locked_by` and incremented `lease_epoch`. Every state update must match the current lease token and epoch.

**External actions:** never hold a PostgreSQL transaction open across helper/network calls. Persist each verified receipt and phase advance in a short transaction, guarded by the expected prior phase and current lease.

**Registry commit:** in one transaction, lock `server_instances` and the operation; verify the lease/epoch, phase `secrets_staged`, expected generation, pinned helper receipts, server lifecycle/occupancy and no active allocations/reservations/unresolved matches. Update active digest, process generation, heartbeat sequence and issue timestamp on `server_instances`; set operation phase to `registry_committed`. Either both changes commit or neither does.

**Ready:** do not mark ready from a helper receipt alone. Require helper start receipt and a fresh authenticated Dedicated Server heartbeat for the exact target generation. Update operation phase/status to `ready` and set `ready_at`.

### Migration review gates before SQL execution

- Confirm all named constraints and indexes against actual PostgreSQL 19 syntax and repository naming conventions.
- Decide and document the caller idempotency-key contract (the proposed table uses `operation_id` as that key).
- Decide whether signed helper receipt bytes must be retained for forensic verification; current design stores canonical receipt digest/ID/sequence after cryptographic verification. If full receipt retention is required, define a bounded, versioned, non-secret receipt payload column explicitly.
- Define the trigger function and legal transition matrix; test phase monotonicity and immutable-column enforcement.
- Test that the partial unique index blocks a second operation in `dead_letter` and `recovery_required`, but permits a new operation after `ready` or safe `cancelled`.
- Test lease claim/takeover with `SKIP LOCKED` and fencing epochs.
- Test that the registry-commit transaction cannot advance if any prerequisite receipt or generation check is missing.
- Run migration `status` and `plan` against a disposable PostgreSQL 19 database before any `up`; `plan` must not modify schema.
- Preserve every existing migration checksum. Do not alter migrations 014, 022, 023, 025, 026 or 027.

## Cryptographic profile and key hierarchy

### Backend at-rest protection

- Generate a fresh random 256-bit DEK for each rotation operation.
- Encrypt the candidate using AES-256-GCM with a unique nonce and authenticated context binding protocol version, operation ID, server instance ID and target generation.
- Wrap the DEK using a dedicated operational KEK. Store ciphertext, wrapped DEK, key ID and format version only.
- Keep the operational KEK available only to the narrowly scoped Credential Worker. Do not reuse the registration-outbox encryption key or unrelated application keys.
- Maintain a separate recovery KEK under offline/operator-controlled custody. Recovery procedures must be tested; the recovery key is not loaded into every worker.
- Key IDs and format versions are mandatory so that KEK rotation and ciphertext migration can be performed without guessing.

### Backend-to-helper delivery

Use RFC 9180 HPKE with a fixed suite for protocol version 1:

- KEM: DHKEM(X25519, HKDF-SHA256), ID 0x0020.
- KDF: HKDF-SHA256, ID 0x0001.
- AEAD: AES-256-GCM, ID 0x0002.
- Mode: Base mode, with sender authentication provided separately by an Ed25519 signature over the complete canonical envelope.

The envelope binds protocol version, operation ID, server instance ID, recipient helper key ID, expected and target generation, issue/expiry times, HPKE encapsulated key and ciphertext, plus backend signing key ID and signature. HPKE `info` and AEAD AAD bind the server, operation, generation and recipient key identity. The exact wire contract is fixed below; JSON serialization is not part of the protocol.

#### PSZH binary envelope v1

All multibyte integers are unsigned big-endian. UUIDs are the 16 bytes represented by the canonical UUID hex digits with hyphens removed, in network/display order. No padding, optional fields, alternate encodings or trailing bytes are permitted.

| Order | Field | Encoding / constraint |
|---:|---|---|
| 1 | Magic | 4 bytes ASCII `PSZH` |
| 2 | Version | u16 = 1 |
| 3 | KEM ID | u16 = `0x0020` (DHKEM(X25519, HKDF-SHA256)) |
| 4 | KDF ID | u16 = `0x0001` (HKDF-SHA256) |
| 5 | AEAD ID | u16 = `0x0002` (AES-256-GCM) |
| 6 | Flags | u16 = 0; any other value is rejected |
| 7 | Issued-at | u64 Unix seconds UTC |
| 8 | Expires-at | u64 Unix seconds UTC |
| 9 | Expected generation | u64 |
| 10 | Target generation | u64; must equal expected + 1 |
| 11 | Operation ID | 16-byte UUID |
| 12 | Server instance ID | 16-byte UUID |
| 13 | Recipient helper key ID | u16 byte length (1–128), then ASCII bytes matching `[A-Za-z0-9._:-]+` |
| 14 | Backend signing key ID | Same length and character rules |
| 15 | HPKE encapsulated key `enc` | Exactly 32 raw X25519 public-key bytes |
| 16 | HPKE ciphertext length | u32; 16–4096 bytes |
| 17 | HPKE ciphertext | Exact declared length; includes the 16-byte AES-GCM tag appended by RFC 9180 AEAD |
| 18 | Signature | Exactly 64 bytes, Ed25519 |

The signature is Ed25519 over the exact byte string `ASCII("psz-credential-rotation-envelope-signature-v1") || 0x00 || envelope_bytes[0..signature_offset)`. It is not a signature over decoded fields or reserialized data. The signature is the final 64 bytes. The backend signing key ID selects a trusted Ed25519 public key from helper/backend trust configuration; it is not itself a trust assertion.

HPKE Base mode uses RFC 9180 suite IDs above. The recipient key is the helper's raw 32-byte X25519 public key. The HPKE `info` is the concatenation, without length prefixes except the key ID, of:

```text
ASCII("psz-credential-rotation-hpke-v1") || 0x00
operation_id[16] || server_instance_id[16]
expected_generation[u64] || target_generation[u64]
recipient_key_id_length[u16] || recipient_key_id[ASCII]
```

The AEAD AAD is:

```text
ASCII("psz-credential-rotation-envelope-aad-v1") || 0x00
version[u16] || kem_id[u16] || kdf_id[u16] || aead_id[u16]
operation_id[16] || server_instance_id[16]
expected_generation[u64] || target_generation[u64]
issued_at[u64] || expires_at[u64]
recipient_key_id_length[u16] || recipient_key_id[ASCII]
backend_signing_key_id_length[u16] || backend_signing_key_id[ASCII]
```

HPKE plaintext is exactly the UTF-8 bytes of the generated Dedicated Server admission credential; no JSON wrapper or trailing NUL is included. The existing at-rest AES-256-GCM candidate and DEK-wrap formats are decrypted by the backend delivery component using the same operation/server/target-generation AAD established by the candidate protector. The plaintext candidate is held only in process memory, then sealed to the pinned helper X25519 key. The component returns only the binary envelope and its digest; it does not return the plaintext candidate.

#### Time and receiver validation

Times are integer Unix seconds in UTC. For a newly received operation, the helper must reject if `issued_at > now + 30s`, `issued_at < now - 300s`, `expires_at <= now`, `expires_at <= issued_at`, or `expires_at - issued_at > 300s`. The backend envelope builder enforces the same bounds. Expiry is exclusive: an envelope is expired at the instant `now == expires_at`. The helper validates the Ed25519 signature and trusted signing-key ID before HPKE decryption, then checks the expected server ID, recipient key ID, generation transition and local process generation. It rejects unknown versions/suites/flags, malformed lengths, non-canonical key IDs, trailing bytes and invalid GCM authentication.

An operation already accepted into the helper's durable journal is not re-authorized as a new delivery after expiry: a query/recovery by the same operation ID and exact envelope digest returns its existing state/receipt. Expiry never permits the same operation ID to be rebound to different bytes.

HPKE encryption does not itself provide durable replay protection or operation idempotency. Those are enforced by the helper journal and backend state machine. The helper rejects a wrong server/key/generation, invalid signature, expired new envelope, invalid ciphertext, stale generation, or operation ID reused with a different envelope digest.

The helper's X25519 private key and Ed25519 private key are distinct. Do not assume an X25519 key can be stored or used directly by TPM2 without a platform-specific implementation and validation.

### VPS enrollment and helper identity

- Enrollment uses a short-lived, single-use token bound to one `server_instance_id`; it is not the Community Agent pairing code.
- The helper generates its own signing and HPKE key pairs locally. Private keys never leave the VPS.
- The helper proves possession by signing a fresh backend challenge containing a nonce, server ID, public keys/key IDs and expiry.
- Backend verifies token freshness, one-time consumption, signature and proof of possession before registering the public keys as pending.
- A test envelope and signed receipt must succeed before the recipient key becomes active.
- Key replacement requires proof by the current signing key and proof of possession by the new key, followed by a test delivery. If the old key is lost, use a controlled operator re-enrollment flow after fencing the old process/key; do not trust a replacement key solely because the Agent delivered it.

### PSZR v1 signed helper receipt contract

The helper receipt is a binary protocol, not JSON. All multibyte integers are unsigned big-endian. UUID fields are the 16 raw bytes of canonical UUID hex digits in display/network order. The Ed25519 signature is the final 64 bytes and covers the exact preceding bytes.

| Order | Field | Encoding / rule |
|---:|---|---|
| 1 | Magic | 4 ASCII bytes `PSZR` |
| 2 | Version | u16 = 1 |
| 3 | Action | u8: 1 `process_fenced`, 2 `secrets_staged`, 3 `credential_activated`, 4 `start_requested` |
| 4 | Result | u8 = 0 (success only; failures use authenticated transport error schema, not success receipts) |
| 5 | Flags | u16 = 0; other values rejected |
| 6 | Issued-at | u64 Unix seconds UTC |
| 7 | Sequence | u64, strictly increasing per operation journal |
| 8 | Expected generation | u64 |
| 9 | Target generation | u64; must equal expected + 1 |
| 10 | Observed generation | u64; generation of the process state the helper acted against |
| 11 | Operation ID | 16-byte UUID |
| 12 | Server instance ID | 16-byte UUID |
| 13 | Action-context digest | 32 raw SHA-256 bytes; all zero for `process_fenced`, PSZH envelope SHA-256 for `secrets_staged`, `credential_activated` and `start_requested` |
| 14 | Receipt ID | u16 byte length (1–128), then canonical ASCII `[A-Za-z0-9._:-]+` |
| 15 | Helper signing key ID | Same length and character rules |
| 16 | Signature | 64-byte Ed25519 signature |

Signature input is exactly `ASCII("psz-credential-rotation-helper-receipt-signature-v1") || 0x00 || receipt_bytes[0..signature_offset)`. No decoded/re-serialized representation is signed. The receipt digest persisted by the backend is SHA-256 over the complete binary receipt, including signature.

The helper emits a receipt only after the corresponding local journal transition is durable. The receipt's `sequence` is monotonic within one operation journal: the first successful action starts at 1, each distinct next phase increments it, and a replay of the same operation/action returns the exact same receipt bytes and sequence. Reusing an operation ID with different action inputs or a different PSZH envelope digest is a conflict. Sequence values must increase across the four persisted actions; PostgreSQL migration 057 already enforces this ordering.

`observed_generation` identifies the generation the helper actually observed while performing the action. For the four pre-ready actions above, it must equal the operation's expected generation; a ready observation is not a receipt action in v1 and is verified through a separate signed inspection contract before the backend marks the operation ready. This prevents a receipt from claiming that a process was already running the target generation merely because a start request was accepted.

#### Receipt verification and replay rules

Backend verification order: strict parse and exact-length/trailing-byte rejection; version/action/result/flags; expected helper key ID; Ed25519 signature against the operation's pinned `receipt_ed25519` public key; exact operation/server/generation/action/digest binding; issue-time freshness; sequence greater than the last previously persisted receipt sequence for this operation. Time rules match the envelope policy: reject `issued_at > now + 30s` and `issued_at < now - 300s`. There is no receipt expiry field: the signature proves a historical durable result, and operation/lease state determines whether that result may advance backend state. A repeated exact receipt after a lost database response is accepted only while the database phase is still immediately before that action and the sequence is greater than the previously persisted phase receipt. Once committed, a duplicate is recognized as already completed and cannot advance another phase.

The backend must not trust receipt IDs, sequence numbers, action names, generation values or digests from an HTTP response until signature verification succeeds. It stores only receipt ID, SHA-256 digest and sequence in the matching migration 057 columns; it does not store arbitrary helper response bodies or secret material.

#### Backend ↔ helper transport authentication

The helper API is reachable only over a dedicated private network path and HTTPS with TLS 1.3 mutual authentication. Both peers validate certificate chains against a dedicated credential-rotation CA trust bundle, verify validity dates and key usage/EKU, and require an exact URI SAN identity:
- backend client: `spiffe://psz/backend/credential-rotation-worker`;
- helper server: `spiffe://psz/server-helper/<server_instance_id>`, where the UUID is the operation's exact target server.

The helper rejects a backend client certificate with any other URI SAN. The backend rejects a helper certificate whose URI SAN does not exactly match the operation's server ID. Do not disable certificate verification, fall back to public Internet TLS, accept hostname-only identity, or use the Community Agent bearer credential as transport authentication. TLS identity authenticates the connected peer; the signed PSZR receipt independently authenticates the durable operation result. The helper's Ed25519 signing key remains distinct from its TLS private key and HPKE private key.

Certificate issuance, renewal, revocation distribution, and CA private-key custody are separate PKI lifecycle work and remain unimplemented. Until that PKI and helper endpoint exist, no live transport call is permitted.

#### Durable envelope reload after worker restart

The operation store exposes `loadEnvelope()`. It retrieves the exact immutable PSZH bytes only while the caller holds the current operation lease (worker ID, opaque `locked_by`, lease epoch and unexpired deadline). It recomputes SHA-256 and checks the parsed envelope's operation/server IDs, expected/target generations, pinned HPKE key ID, backend signing key ID and persisted issued/expiry metadata before returning bytes.

The reload path deliberately does not reject an expired envelope solely because its first-delivery TTL has elapsed. This is required for exact helper-journal recovery: after a lost response, a replacement worker must resend the original byte-identical envelope so the helper can return the original action receipt. The helper must still reject a first-time action using an expired envelope. The reload method does not create a new envelope or extend its expiry.

Mocked-store tests cover exact byte recovery, digest tampering and stale-lease rejection. PostgreSQL integration coverage for this new reload method is not yet present.

#### Helper action HTTP contract — designed, runtime not implemented

The backend-to-helper API uses one operation-scoped action endpoint:

`POST /v1/credential-rotations/{operation_id}/actions/{action}`

Allowed action path segments are `process-fenced`, `secrets-staged`, `credential-activated`, and `start-requested`. The path operation UUID must exactly match the operation ID embedded in the PSZH envelope.

Every action request carries the exact same immutable PSZH v1 envelope bytes:
- `Content-Type: application/vnd.psz.pszh-v1`
- `Accept: application/vnd.psz.pszr-v1`
- `Cache-Control: no-store`
- no plaintext credential, JSON wrapper, bearer token, or client-supplied generation fields.

A successful completed action returns HTTP 200 with the exact canonical signed PSZR v1 bytes and `Content-Type: application/vnd.psz.pszr-v1`. The backend accepts no redirect, alternate content type, oversized body, or non-200 response as a receipt. Error responses may contain only a bounded, sanitized machine-readable error code; their body is never treated as a receipt. The client does not invent retries: the durable worker retries the same operation ID and byte-identical envelope after transport ambiguity.

Helper action semantics:
1. `process-fenced`: verify and durably journal the envelope, stop/fence the old process generation, and return PSZR action 1. Do not decrypt or write the candidate during this action. Its action-context digest is 32 zero bytes as specified by PSZR v1.
2. `secrets-staged`: decrypt the candidate only in helper memory, pipe it directly to the protected systemd credential-encryption path, and durably stage the resulting encrypted credential without activating it; return PSZR action 2 bound to the PSZH SHA-256.
3. `credential-activated`: only after backend registry commit, atomically make the staged credential the active systemd credential while keeping the process stopped; return PSZR action 3 bound to the PSZH SHA-256.
4. `start-requested`: request systemd start for the target generation and durably record the request before returning PSZR action 4 bound to the PSZH SHA-256. This receipt confirms the start request, not process readiness.

The helper journal must enforce exact operation/envelope-digest binding and action order. An exact retry for an already completed operation/action returns the original receipt bytes and sequence. A different envelope digest for the same operation, a skipped action, stale generation, invalid signature, or first-time expired envelope is rejected. Repeating the same envelope on every action lets the helper independently bind each call to the immutable operation without introducing a second command-signing format.

There is no PSZR `ready` action, and one must not be added. Final readiness is a separate three-part condition: (1) the backend has persisted the signed `start_requested` PSZR receipt for this operation and target generation; (2) the helper's independent `inspect_generation(operation_id, target_generation)` observation confirms that the exact target process is active and healthy; and (3) the registry receives a fresh authenticated heartbeat with `status=ready` and the exact target `processGeneration`. A helper HTTP 200, a `start-requested` receipt, or a heartbeat by itself is insufficient.

#### Helper generation inspection contract — required before phase-worker completion

The existing helper action endpoint is intentionally limited to the four PSZR actions. Inspection is a read-only operation, not a fifth PSZR action and not a phase transition. It must be a distinct authenticated mTLS request scoped to the exact operation UUID and target generation. The request contains no credential material. The response must identify the operation, server instance, target generation, observed process generation, process state, and observation time; it must fail closed on an unknown operation, generation mismatch, stale observation, or ambiguous systemd state.

The backend must validate the response against the claimed operation and the pinned helper identity, then persist a non-secret inspection observation under the current worker lease. The observation must be immutable for its observation ID/digest and bound to the operation ID, server ID, target generation, helper key identity, and timestamp. A retry after response loss must query the same operation/generation and must not fabricate a successful observation. The operation may become `ready` only after this persisted inspection is successful and a fresh authenticated heartbeat for the same target generation has been accepted. The heartbeat handler/registry must consult this durable rotation state before promoting a rotation generation to allocatable `ready`; otherwise the existing heartbeat path can promote a process using only the new admission credential, before helper inspection has been durably recorded.

**Implementation progress (migration 062 and worker-store persistence):** migration `062_server_credential_rotation_helper_inspection.sql` adds an all-null/all-present immutable observation bundle to `server_credential_rotation_operations`: inspection ID, SHA-256 of exact response bytes, target/observed generation, process state, health flag, helper observation time, database receipt time and registry heartbeat-sequence snapshot. Its trigger permits the first observation only while the operation remains at `start_requested` under the unchanged live worker lease, requires the exact target generation and healthy running state, and captures the current registry generation/heartbeat sequence. It does not store response bytes or credential material.

`PostgresServerCredentialRotationOperationWorkerStore.persistInspection()` now uses a PostgreSQL transaction with a deliberate lock order: registry server row first, then operation row. It verifies the live lease, exact target generation, validates the healthy observation fields, hashes the exact received response bytes, persists the immutable observation and heartbeat-sequence snapshot, and recognizes only an exact same-lease retry. A conflicting observation is rejected. Unit tests cover lock ordering, lease predicates, exact retry, digest conflict and generation rejection. These tests are mocked SQL tests; they do not replace the required PostgreSQL 19 integration test of migration triggers and concurrent heartbeat behavior.

**Inspection HTTP contract now implemented client-side:** `CredentialRotationHelperHttpClient.inspectGeneration()` performs a read-only TLS 1.3 mTLS `GET /v1/credential-rotations/{operationId}/generation-inspection?target_generation={decimal}` with no credential material. It requires media type `application/vnd.psz.helper-generation-inspection-v1+json`, identity content encoding, a response no larger than 4 KiB, and an exact version-1 JSON field set binding inspection ID, operation UUID, server UUID, target/observed generation, `process_state=running`, `healthy=true`, and a canonical UTC timestamp within the freshness window. It returns the exact response bytes for `persistInspection()` to hash. Test coverage includes a real loopback TLS 1.3 mTLS exchange, exact operation/generation binding, unhealthy/mismatched/stale response rejection. This defines a backend client contract; it does not prove that a VPS Helper endpoint implements it.

**Remaining gaps:** no rotation-specific readiness gate in `PostgresDedicatedServerRegistry.heartbeat()`; no atomic worker transition from `start_requested` to terminal `ready`; and no PostgreSQL 19 integration test for migration 062, its trigger, heartbeat race or final ready transition. The helper identity is authenticated by the existing TLS 1.3 mTLS certificate and server-specific SPIFFE URI SAN; the operation's pinned `helper_signing_key_id` remains the operation's receipt-key reference. Do not mark the rotation workflow complete until the remaining gaps and integration tests are implemented.

**Status:** protocol contract designed; backend HTTPS mTLS client is implemented in `src/server-credential-rotation-helper-http-client.ts`. It resolves a per-server HTTPS origin, uses only the dedicated CA bundle, requires TLS 1.3, validates the backend client certificate validity/private-key match and exact backend SPIFFE URI SAN, validates the helper hostname and exact server-specific helper SPIFFE URI SAN, sends only the immutable PSZH bytes, rejects redirects/non-200 responses/wrong media types/encoded or oversized receipts, and returns raw PSZR bytes for separate cryptographic verification. It does not parse receipts, retry requests, persist state, or mark phases. The helper endpoint, PKI issuance/renewal/revocation, production CA custody and live mTLS integration remain `NOT IMPLEMENTED`; the current worker does not invoke this client.

**HTTP client tests:** `src/server-credential-rotation-helper-http-client.test.ts` covers invalid origins, operation/action/envelope bounds, invalid backend certificate identity, timeout bounds, a local TLS 1.3 mTLS exchange with exact PSZH byte preservation, backend client-certificate presentation, server-specific helper SPIFFE SAN rejection, redirects, incorrect media types, encoded responses and oversized receipt bodies. Test-only Ed25519 certificates are under `src/test-fixtures/credential-rotation-mtls.json`; their private keys are not production credentials. The full helper HTTP client and TLS 1.3 mTLS integration tests passed PostgreSQL 19 CI run #4927, including strict type-check, production build, all tests and disposable-database backup/restore. They do not exercise a deployed VPS helper or production PKI.

**Implementation status:** `src/server-credential-rotation-helper-receipt.ts` implements strict PSZR v1 parsing, Ed25519 verification against raw pinned helper public-key bytes, operation/action/server/generation/digest binding, freshness checks and per-operation replay sequence checks. Unit tests cover valid receipts, tampering, truncation, trailing bytes, wrong signer, replay, wrong action/operation/generation/digest, process-fence digest semantics and clock bounds. The receipt codec and tests passed full CI run #4833: PostgreSQL 19 startup/version verification, deployment-script checks, dependency install, strict type-check, production build, all tests and disposable PostgreSQL backup/restore. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52099898744`. The codec/verifier does not perform HTTP transport or write operation phase state.

### PostgreSQL registry-commit guard (migration 061)

Migration 061 adds a trigger for `secrets_staged -> registry_committed`. It independently requires the live unchanged operation lease, the immutable PSZH envelope, both prerequisite PSZR receipts, and the pinned active helper signing key. It locks the helper key and authoritative server row, then verifies that the server row already contains the operation's exact target generation and candidate digest, heartbeat sequence zero, an idle provisioning/offline state, no active allocations/reservations/unresolved matches, and completed initial bootstrap for provider-managed servers.

The integration test first attempts the phase-only UPDATE while the server row still has the old generation/digest and confirms PostgreSQL rejects it. The subsequent `commitRegistry()` transaction updates the registry and phase together and passes the same trigger. Migration 061 and this PostgreSQL 19 integration test passed CI run #4894.

Operation failure settlement

**File:** `src/postgres-server-credential-rotation-operation-worker-store.ts`, method `settleFailure()`.

Failure settlement is fenced by operation ID, worker ID, lock token, lease epoch and unexpired lease. It increments `failure_attempts`, stores only a bounded machine error code, clears the lease, and selects a durable outcome:
- retryable failure below the attempt limit -> `retry_wait` with bounded caller-supplied backoff;
- permanent failure or exhausted attempts while still `prepared` and with no persisted PSZH envelope -> `dead_letter`;
- permanent failure or exhausted attempts after an envelope exists, or after any later phase -> `recovery_required`.

The envelope-presence rule is intentional: a helper call may have succeeded even when its HTTP response was lost. Once the immutable envelope exists, the backend cannot prove that no remote side effect occurred, so it must not classify the operation as safely dead-lettered. Stale workers cannot settle a replacement worker's lease.

Unit tests cover retry scheduling, safe pre-envelope dead-letter, post-envelope recovery-required, and stale-lease rejection. These changes passed full PostgreSQL 19 CI run #4932, including type-check, production build, all tests and backup/restore.

Atomic registry commit store

**File:** `src/postgres-server-credential-rotation-operation-worker-store.ts`, method `commitRegistry()`.

The store uses one PostgreSQL transaction and locks the operation row under its exact worker ID, opaque lease token, lease epoch and unexpired deadline. It then locks the authoritative `server_instances` row and pinned active helper receipt-signing key. Commit is permitted only from `secrets_staged`, at the exact expected generation, for an offline/provisioning zero-player server, after initial provider bootstrap readiness where applicable, and with no active allocations, reservations or unresolved matches.

The transaction updates `server_instances.admission_credential_hash`, `process_generation`, heartbeat sequence and credential issue timestamp, then advances the operation to `registry_committed` with the same lease fence. A lost lease or failed phase update rolls back both registry and operation changes. A retry after a lost response returns idempotent success only when the operation phase and server generation/digest already agree. The method never loads or returns the plaintext candidate.

Current tests cover SQL transaction ordering, exact lease predicates, idempotent recovery after commit, and rollback when the server is busy. A live PostgreSQL 19 integration test now exercises request admission, operation handoff/claim, receipt phase prerequisites, atomic registry generation/digest update, heartbeat-sequence reset and idempotent retry. It passed in CI run #4891.

PostgreSQL receipt write guard (migration 060)

**File:** `migrations/060_server_credential_rotation_receipt_lease_guard.sql`.

Migration 060 adds a database trigger that independently checks every receipt metadata mutation. It requires a processing operation with non-null worker/lock identities, an unchanged lease epoch and lock deadline, and a lease deadline that is still in the future. Exactly one receipt triplet may be added per UPDATE, and it must be paired with its exact one-step phase transition. The guard checks the required PSZH envelope and locks the pinned active Ed25519 helper-key row `FOR SHARE` while the receipt update is committed, preventing a concurrent key lifecycle update from racing that statement.

The PostgreSQL integration test now verifies that a direct receipt UPDATE fails after the operation lease is released, succeeds after a new live lease is claimed, and rejects adding a later-action receipt without its matching phase transition. The migration 060 trigger and PostgreSQL 19 integration coverage passed CI run #4880.

**Security boundary:** the trigger validates that the row has a live lease; it cannot independently authenticate possession of the opaque `locked_by` token by an arbitrary SQL client. The application worker UPDATE still includes exact worker ID, lock token, lease epoch and expiry predicates. Preventing any other database principal from issuing UPDATEs requires restrictive table privileges and a narrowly scoped stored procedure/role boundary; the repository's current migration set does not yet establish that DB-role contract. Therefore this guard is a database invariant, not a substitute for least-privilege database grants.

PSZR receipt persistence store

**File:** `src/postgres-server-credential-rotation-operation-worker-store.ts`, method `persistReceipt()`.

The store loads the operation's pinned helper Ed25519 public key and all prior receipt sequence metadata under the current live worker lease. It verifies the canonical PSZR v1 signature and binds the receipt to the operation ID, server ID, helper signing key ID, expected/target/observed generations, action, and action-context digest. For `process_fenced`, the required action-context digest is 32 zero bytes; for `secrets_staged`, `credential_activated`, and `start_requested`, it is the immutable PSZH envelope SHA-256. The receipt sequence must be strictly greater than the preceding action's sequence and fit PostgreSQL BIGINT.

After verification, one conditional UPDATE writes the action's receipt ID, SHA-256 digest and sequence while advancing the protocol phase. The UPDATE is fenced by worker ID, lease token, lease epoch, unexpired lease, expected current phase, previous receipt sequence and active pinned helper signing key. This keeps receipt metadata and phase advancement atomic. A retry is accepted only when the exact receipt ID, digest and sequence already exist; a different receipt conflicts and cannot overwrite the first one.

The schema intentionally stores receipt metadata and the digest of the canonical signed receipt, not arbitrary helper response JSON or receipt payload bytes. The cryptographic verifier remains responsible for signature validation. The new worker-store tests cover process-fenced persistence, staged-receipt envelope binding, monotonic sequence, idempotent replay, invalid signatures and stale leases. These changes passed full PostgreSQL 19 CI run #4874, including type-check, production build, all tests and backup/restore.

PSZH envelope persistence store

**File:** `src/postgres-server-credential-rotation-operation-worker-store.ts`, method `persistEnvelope()`.

The store accepts the PSZH bytes and the backend signing public key, verifies the PSZH signature and its expected backend key ID, helper key ID, server instance ID and expected process generation, and computes SHA-256 over the exact bytes before persistence. It then performs one conditional UPDATE fenced by operation ID, server ID, `status='processing'`, `phase='prepared'`, worker UUID, current `locked_by` lease token, exact `lease_epoch`, and an unexpired `locked_until`; it also requires `delivery_envelope IS NULL`. The UPDATE stores bytes, digest, issue/expiry timestamps and backend signing key ID atomically.

If the UPDATE returns no row, the store reads the durable envelope. It returns an idempotent success only when every stored byte and metadata value matches the submitted verified envelope. A different envelope, absent envelope, wrong server or stale lease is rejected; it never overwrites an existing envelope. PSZH verification also binds the signed operation ID, server ID, helper key ID, expected process generation and backend signing key ID to trusted database/configuration values. The exact retry can be recognized after the operation has advanced only while the same worker ID, lease token and lease epoch still own a live processing lease; even the idempotent read is lease-fenced, so a stale worker cannot retrieve the envelope for delivery. PSZH verification still enforces its delivery freshness window: an expired envelope is not considered eligible for a new network send. A worker must not regenerate a new envelope for that same operation.

Tests exercise successful fenced persistence, required SQL lease predicates, byte-identical retry, different-envelope conflict, missing stored envelope and rejection of tampered signatures before the write. The store and tests passed full PostgreSQL 19 CI run #4868.

### Migration 059 — durable PSZH envelope storage

**File:** `migrations/059_server_credential_rotation_envelope_storage.sql`.

Migration 059 adds nullable, all-or-none envelope fields to `server_credential_rotation_operations`:
- `delivery_envelope BYTEA`: exact PSZH v1 bytes, bounded to 1–65,536 bytes;
- `delivery_envelope_sha256 CHAR(64)`: lowercase SHA-256 hex over the complete byte sequence, including backend signature;
- `delivery_envelope_issued_at_unix_seconds BIGINT` and `delivery_envelope_expires_at_unix_seconds BIGINT`: bounded to a positive interval of at most 300 seconds;
- `backend_signing_key_id TEXT`: bounded key identifier embedded in the PSZH envelope.

The bundle is initially absent. It may be written only in a separate UPDATE after operation creation, while the operation is still in `prepared`, has `status='processing'`, and has a live worker lease. This is deliberately separate from inbox-to-operation handoff. The first successful write is immutable: the envelope bytes, digest, timestamps and signing-key ID cannot be replaced, cleared or independently edited. A retry must load and transmit the stored bytes unchanged; it must not call the envelope sealer again for that operation. The database enforces bundle completeness, size, identifier syntax, digest syntax and time-window bounds. The worker/store must additionally compute SHA-256 over the exact bytes and compare it before every send; the migration does not assume the optional PostgreSQL `pgcrypto` extension.

The schema does not claim that arbitrary bytes are a valid PSZH envelope: strict PSZH parser/signature verification remains an application responsibility before persistence and again before transport. The backend signing private key is not stored in this row. The persisted key ID is metadata only.

Migration 059 is additive; migrations 057 and 058 are not modified. The new SQL and migration-runner PostgreSQL 19 assertions passed full CI run #4839: PostgreSQL 19 migration application, TypeScript strict type-check, production build, all tests and disposable PostgreSQL backup/restore. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52100314812`. The migration has not been applied to an operational database.

### Operation-phase worker claim store status

**Implemented as a claim-only persistence boundary; not yet a delivery worker.** `src/postgres-server-credential-rotation-operation-worker-store.ts` claims prepared/retryable operations and expired processing leases with `FOR UPDATE SKIP LOCKED`, a fresh per-claim `locked_by` token and incremented BIGINT `lease_epoch`. It returns immutable operation identity, encrypted candidate material, pinned helper public keys and their lifecycle states. It does not return plaintext, call the helper, verify receipts, or advance an operation phase. Retired pinned public keys remain observable for policy decisions; revoked keys must prevent new external delivery and route the operation to controlled recovery rather than silently substituting a different key.

The associated unit test covers SQL lease fencing markers, public-key/ciphertext shape and BIGINT precision beyond JavaScript's safe integer range. The claim-store addition and its tests passed CI run #4826: PostgreSQL 19 startup/version verification, deployment-script checks, dependency install, type-check, production build, all tests and disposable PostgreSQL backup/restore. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52099574323`. The next implementation boundary is the signed helper receipt wire contract and transport authentication; only after those are fixed should a phase executor perform `fence_process` and `stage_credential`.

### Binary envelope implementation status

**Implemented in source and verified by CI; not yet wired into the rotation phase worker:** `src/server-credential-rotation-delivery-envelope.ts` provides PSZH v1 encoding, RFC 9180 HPKE Base-mode sealing, Ed25519 signing, strict parsing, signature verification and freshness/server/key/generation checks. It unwraps the per-operation DEK and decrypts the at-rest candidate using the existing protector AAD, verifies the stored SHA-256 digest and candidate format, seals the candidate to the pinned helper X25519 public key, and clears plaintext/DEK buffers after use. The module does not perform HTTP delivery, read signing keys from environment, or change operation phases.

Tests in `src/server-credential-rotation-delivery-envelope.test.ts` cover helper-side HPKE decryption of a generated envelope, Ed25519 verification and signing-key ID pinning, canonical parse round-trip, envelope digest, signature tampering, truncation, wrong server binding and expiry. The full CI run #4821 passed: PostgreSQL 19 startup/version verification, deployment-script checks, dependency install, type-check, production build, all tests and disposable PostgreSQL backup/restore. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52098987116`. A real independent helper implementation and RFC 9180 test-vector interoperability are still required before production use.

## Root helper and systemd contract

The root helper is a separate, narrowly scoped privileged component. It exposes fixed typed operations only:

- `fence_process(operation_id, expected_generation)`
- `stage_credential(operation_id, target_generation, envelope)`
- `activate_credential(operation_id, target_generation)`
- `start_generation(operation_id, target_generation)`
- `inspect_generation(operation_id, target_generation)`
- `recover_operation(operation_id)`

It must not accept arbitrary shell commands, executable paths, unit names, filesystem paths or generic decrypt requests. Unit name, credential ID, storage directory, executable path, ownership and permissions are fixed by root-owned configuration. Helper IPC is authenticated and local; the unprivileged Agent cannot impersonate the helper.

For staging, the helper verifies the envelope and signature, checks the local journal, decrypts only in process memory, and passes plaintext to `systemd-creds encrypt` over standard input. The encrypted result is written to a root-only temporary file and atomically renamed into a generation-specific staged location. Plaintext must not be placed in argv, environment variables, logs, persistent temporary files or Agent-readable paths.

The Dedicated Server unit uses `LoadCredentialEncrypted=` to make the activated credential available read-only to the service process through `$CREDENTIALS_DIRECTORY`. The service receives plaintext only at activation time; the helper does not provide an arbitrary plaintext-read API.

Require systemd 250 or later for the documented `systemd-creds encrypt` workflow, and feature-detect the actual target host. `LoadCredentialEncrypted=` is documented in systemd.exec and was introduced earlier; do not incorrectly treat the two features as having the same introduction version. systemd-creds supports host-key, TPM2-key, or combined protection modes. Host key protection is the baseline; TPM2 binding is an optional hardening mode only after target hardware, firmware, systemd build and recovery behavior have been tested. Losing the TPM or host installation can affect decryptability, so recovery and re-enrollment must be operationally defined.

## Helper journal, receipts and replay protection

The local journal is durable across helper restarts and records operation ID, server ID, target generation, envelope digest, phase, per-operation monotonic receipt sequence, helper key ID and timestamps. Receipt sequence numbers increase across the phases of one operation; they are not a global helper counter requiring a separate global sequence table. It never records plaintext credentials or private keys.

- Same operation ID + same envelope digest: return the existing receipt/state; do not repeat a non-idempotent side effect.
- Same operation ID + different digest: reject as conflict.
- Old or mismatched generation: reject.
- Expired envelope: reject a new operation; an already accepted operation may be queried/recovered by ID and digest without accepting a new envelope.
- Receipt transitions are monotonic and signed by the helper identity.
- `staged`, `activated`, `start_requested` and `ready` are distinct facts. A staged receipt is not proof of activation or process start.
- Receipt payloads contain identifiers, generation, phase, digest, sequence and time only.

Backend validates receipt signature, helper identity, server binding, operation binding, target generation, monotonic sequence and expected preceding phase before advancing its database state.

## Failure and recovery rules

| Failure point | Required behavior |
|---|---|
| API response lost after operation creation | Caller retries the same operation ID; backend returns the persisted operation, never creates a second candidate. |
| Worker restarts before helper action | Reclaim the expired lease and resume from persisted phase. |
| Helper stops process but response is lost | Query local journal by operation ID/digest; do not issue an unrelated stop. |
| Helper stages credential but response is lost | Return the same stage receipt from journal. |
| Registry commit response is lost | Read operation and server rows to determine whether the atomic commit completed. |
| Registry commit fails after staging | Keep old process fenced; retry the same operation or safely cancel only after proving no replacement can start. |
| Activation/start response is lost | Query/retry the same operation ID and generation; helper returns durable receipt. |
| New process fails after registry commit | Keep old credential revoked; enter controlled recovery and advance to a replacement generation. |
| VPS is lost | Revoke helper keys, fence the old generation where possible, provision/re-enroll a replacement host and rotate forward. |
| Operational KEK is unavailable | Use the separately controlled recovery key or operator-controlled re-enrollment; never log or export plaintext as a workaround. |

A lease takeover must not invalidate a side effect already accepted by the helper. Database phase transitions require both the current lease token and expected phase; helper operations are independently idempotent by operation ID and digest.

## Security and integration tests required before implementation is considered complete

### PostgreSQL and worker tests

- Candidate creation is persisted once and is immutable across retries.
- Concurrent rotation requests for one server produce one active operation and one target generation.
- Different operation IDs cannot target the same server generation.
- Atomic registry commit changes hash, generation, heartbeat sequence and operation phase together or changes none.
- A worker lease takeover cannot let an expired worker advance state.
- Existing active allocations, reservations, players or unresolved matches block fencing/commit.
- Dead-letter and recovery-required operations block a new rotation.
- Migration applies transactionally, preserves existing server/bootstrap rows and is checksum-stable.
- A migration plan/status run reports the expected pending migration without modifying the database.

### Protocol and helper tests

- Enrollment token is single-use, short-lived and server-bound.
- Invalid signatures, wrong helper keys, wrong server IDs, wrong generations, expired envelopes, altered AAD and altered ciphertext are rejected.
- Exact replay returns the prior receipt; same operation ID with a different digest is rejected.
- Helper restart recovers journal state after stop, stage, activation and start.
- Old process generation cannot authenticate after registry commit.
- New process cannot be marked ready without both helper start confirmation and a fresh authenticated heartbeat for the exact target generation.
- No secret appears in logs, argv, environment, command parameters, audit rows, receipts or Agent-readable storage.
- Real VPS tests verify systemd version, credential permissions, atomic activation, stop/start fencing, TPM2 optional mode and recovery after host reboot.
- Fake-provider tests do not replace real helper/systemd integration tests.

## Implementation sequence

1. Finalize this architecture contract and its migration/store invariants.
2. Execute the authored migration 057 against a disposable PostgreSQL 19 database and add migration/store tests; do not modify migrations 022 or 027.
3. Implement the PostgreSQL rotation store and concurrency/transaction tests.
4. Replace the direct registry mutation endpoint with an idempotent durable-operation API; do not return a newly generated credential from an unjournaled path.
5. Implement the operation-phase delivery worker that retrieves the pinned helper public key, loads the backend signing identity, calls the PSZH v1 envelope component, and persists delivery receipts under lease/phase fencing; then implement helper enrollment and transport.
6. Implement the root helper and systemd integration behind a disabled-by-default feature gate.
7. Run PostgreSQL 19 migration, recovery, protocol and real VPS systemd tests.
8. Enable production rotation only after review and explicit operational approval.

## Official references

- RFC 9180, *Hybrid Public Key Encryption*: https://www.rfc-editor.org/rfc/rfc9180.html — HPKE construction, algorithm identifiers, `info` and AEAD AAD binding, and X25519/HKDF/AES-GCM suite definitions.
- systemd, *Credentials*: https://systemd.io/CREDENTIALS/ — system/service credential model and encrypted credential handling.
- systemd.exec 250: https://www.freedesktop.org/software/systemd/man/250/systemd.exec.html — `LoadCredentialEncrypted=` behavior and service credential access.
- systemd-creds: https://www.freedesktop.org/software/systemd/man/latest/systemd-creds.html — `encrypt` input/output behavior, host key and TPM2 key protection modes.

These references define primitives and systemd behavior; they do not prove that the project's future helper implementation is secure. That requires implementation review and tests on the target VPS environment.

## Post-inspection heartbeat gate — migration 063

**Status: IMPLEMENTED IN SOURCE; NOT VERIFIED BY CI OR POSTGRESQL 19.**

Migration `063_server_credential_rotation_ready_heartbeat.sql` adds `helper_inspection_ready_heartbeat_sequence`; migration `064_server_credential_rotation_latest_ready_heartbeat.sql` makes this marker monotonically follow each subsequent zero-player ready heartbeat. The database guard requires an existing durable Helper inspection, a sequence strictly greater than the inspection snapshot and prior marker, the unchanged live operation lease, and the operation remaining in `processing/start_requested`.

`PostgresDedicatedServerRegistry.heartbeat()` now checks for a matching rotation operation only when the authenticated process reports `ready`. If the operation is at `start_requested` and has a persisted inspection for this exact target generation, a zero-player heartbeat with a strictly later sequence records or advances the latest ready-heartbeat marker. A later non-ready heartbeat advances the registry heartbeat sequence without advancing this marker, invalidating finalization until a new zero-player ready heartbeat arrives. The server registry status remains `starting` (or remains `offline`); it is not published as `ready` by that heartbeat. The marker update is fenced by the live lease and uses BIGINT-safe comparison.

This gate is scoped to a matching inspected rotation operation. When no such operation exists, the existing bootstrap gate, legacy direct credential-rotation heartbeat behavior, allocator-owned state handling and ordinary readiness path remain unchanged.

**Important remaining boundary:** this is only the anti-premature-readiness gate. The worker-side finalization method is still required to lock the server row before the operation row, verify the exact target generation, durable inspection, post-inspection ready-heartbeat marker and live lease, then atomically set operation phase/status to `ready` and server status to `ready`. Until that method and its PostgreSQL 19 concurrency tests exist, the rotation cannot complete to matchmaking readiness.

Migration 063 has been committed to the development branch but has not been applied to any operational database. No merge or deployment was performed.

## Atomic readiness finalization store

**Implemented in source; CI verification pending.** `PostgresServerCredentialRotationOperationWorkerStore.finalizeReadiness()` now performs the final transition in one transaction. It first reads the operation's server identity without a row lock, then locks `server_instances` and finally locks the operation row. This preserves the server → operation lock order used by heartbeat and inspection persistence.

The method verifies the unchanged live worker lease using PostgreSQL's clock, `phase='start_requested'`, `status='processing'`, a durable healthy running inspection for the exact target generation, and the ready-heartbeat marker. It also requires the registry process generation to equal the target, the current registry heartbeat sequence to equal the marker exactly, zero current players, and a non-allocatable server state (`starting` or `offline`). The exact sequence equality is important: any later heartbeat, including `starting` or `unhealthy`, prevents stale readiness from being published.

The operation transition to `phase='ready'/status='ready'` and the registry transition to `status='ready'` are committed together. Any failed predicate or failed conditional update rolls back both. A retry after a completed commit returns an idempotent result only when the operation and registry already agree on the target generation and ready state.

Store tests were added for server-before-operation lock order, atomic dual-row updates, and rejection when the registry heartbeat has advanced beyond the recorded ready heartbeat. These tests have been authored but have not yet been confirmed by CI. The latest push-triggered CI run must complete before this code is described as verified.

## Verification record — CI #4956

The heartbeat schema-compatibility guard and corrected inspection persistence test were verified by **Server Directory CI #4956**. Type-check, production build, all tests, and the disposable PostgreSQL 19 backup/restore job completed successfully.

A separate PostgreSQL 19 integration test for migrations 063–064 now passes in **Server Directory CI #4960**. It exercises strictly increasing post-inspection heartbeat markers, rejects non-increasing updates, and rejects marker updates under an expired operation lease. Type-check, production build, the complete test suite, and disposable PostgreSQL 19 backup/restore all completed successfully.

## Verification record — CI #4962 (atomic readiness finalization)

**Status: IMPLEMENTED IN SOURCE; VERIFIED BY CI.** This record supersedes the earlier "CI verification pending" statements in the atomic readiness finalization section above.

The PostgreSQL 19 integration test in `src/server-credential-rotation-readiness-migration.test.ts` now exercises the actual `PostgresServerCredentialRotationOperationWorkerStore.finalizeReadiness()` method against an isolated database schema after applying migrations 063–064.

Verified cases:
- A healthy durable inspection for the exact target generation, with a post-inspection ready heartbeat matching the current registry heartbeat sequence and zero players, atomically transitions both the rotation operation and `server_instances` to `ready`.
- Repeating finalization after the commit returns the idempotent `alreadyFinalized` result.
- A stale ready-heartbeat marker (the registry heartbeat sequence has advanced) rejects finalization; the transaction leaves the operation at `start_requested/processing` and the server at `starting`.

**Server Directory CI #4962** completed successfully on 2026-12-27. The workflow verified PostgreSQL major version 19, deployment-script checks, dependency installation, TypeScript type-check, production build, the complete test suite including the PostgreSQL finalization integration cases, and disposable PostgreSQL 19 backup/restore. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52108935970`.

This is CI verification against a disposable PostgreSQL 19 database, not evidence of applying migrations to an operational database or testing a real VPS Helper/systemd process. The VPS Helper endpoint, durable helper journal, live mTLS transport, and end-to-end credential activation remain `NOT IMPLEMENTED` or `NOT VERIFIED`. No operational migration, merge, or deployment was performed.

## Verification record — CI #4964 (heartbeat/finalization concurrency)

**Status: VERIFIED BY CI.** The PostgreSQL 19 integration test now deterministically exercises the server-row serialization point shared by the registry heartbeat path and `finalizeReadiness()`.

The test holds the `server_instances` row lock in a heartbeat transaction, advances the registry heartbeat sequence beyond the operation's recorded ready-heartbeat marker, starts finalization and confirms through `pg_stat_activity` that finalization is waiting on that row lock. After the heartbeat transaction commits, finalization observes the newer sequence and rejects readiness. The persisted state remains `start_requested/processing` with the server `starting`; the heartbeat sequence remains advanced. This verifies that a heartbeat winning the row-lock race cannot be overwritten by stale finalization.

**Server Directory CI #4964** completed successfully on 2026-12-27. PostgreSQL 19 verification, deployment-script checks, dependency installation, TypeScript type-check, production build, the complete test suite including the deterministic concurrency case, and disposable PostgreSQL 19 backup/restore all passed. Run: `https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52110077272`.

The test uses a PostgreSQL transaction to model the heartbeat's server-row lock/update boundary; it does not invoke the full HTTP heartbeat handler or exercise a live helper/VPS. The end-to-end helper transport and systemd activation remain unimplemented/unverified. No operational database migration, merge, or deployment was performed.
