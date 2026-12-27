# 057 — Durable Dedicated Server admission-credential rotation

## Status and scope

**Status: DESIGNED — NOT IMPLEMENTED.** This document defines the target protocol and database contract for rotating an official Dedicated Server admission credential after its initial process bootstrap. It is not evidence that the worker, VPS helper, enrollment protocol, schema migration, or production integration exists.

This workflow applies only to the official Dedicated Server fleet. It does not rotate Community Agent bearer credentials, community-server credentials, heartbeat tokens, service-to-service HMAC keys, or player admission grants.

The initial process bootstrap remains governed by [036 — Dedicated Server process bootstrap and readiness](036-dedicated-server-process-bootstrap.md). Rotation is a separate durable workflow. The existing endpoint `POST /internal/servers/{serverInstanceId}/rotate-admission-credential` is a legacy direct registry mutation and is not a complete implementation of this protocol.

No migration, code change, deployment, or production credential operation is authorized by this design document.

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
| Migration runner | Sorts numbered migrations, checks immutable SHA-256 checksums and applies each migration inside its own transaction under a PostgreSQL advisory lock. | A future migration must be a new immutable numbered file and must not rewrite prior migrations. |

The current migration inventory on this `main` ends at `056_community_agent_fencing_and_rate_limits.sql`. There is no migration 057 in this baseline. There is also no existing architecture document 057 in `docs/architecture/`.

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

## Durable database contract

The proposed next schema migration is `migrations/057_server_credential_rotation_operations.sql`. **It is not written in this change.** The table is new; migrations 022 and 027 remain unchanged.

### Proposed table

`server_credential_rotation_operations` should contain:

- `operation_id UUID PRIMARY KEY`.
- `server_instance_id UUID NOT NULL REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT`.
- `expected_process_generation BIGINT NOT NULL` and `target_process_generation BIGINT NOT NULL`, with target exactly expected + 1 and both non-negative.
- `admission_credential_hash CHAR(64) NOT NULL`, constrained to lowercase hexadecimal SHA-256.
- `candidate_ciphertext BYTEA NOT NULL`, `wrapped_dek BYTEA NOT NULL`, `encryption_key_id TEXT NOT NULL`, and `encryption_version SMALLINT NOT NULL`.
- `status`, `attempts`, `failure_attempts`, `available_at`, `worker_id`, `locked_by`, `locked_until`, `last_error_code`, `created_at`, `updated_at`, and terminal timestamps.
- Non-secret receipt identifiers for process fencing, credential staging, credential activation and process start. Store a receipt digest or bounded opaque receipt ID, not an untrusted free-form response body.
- Optional bounded helper identity/key ID and receipt sequence fields needed to bind receipts to the enrolled helper.

The candidate is immutable after insertion. The encrypted payload contains the exact generated candidate credential; the database stores its digest separately for registry activation. No plaintext credential, private key, HPKE plaintext, or DEK is stored in PostgreSQL.

Required indexes and constraints:

- Unique `(server_instance_id, target_process_generation)`.
- One active operation per server, enforced by a partial unique index. `dead_letter` and `recovery_required` continue to block a second rotation until explicitly resolved; only `ready` and a safely cancelled pre-commit operation are terminal.
- Lease consistency: all lease fields are either null or all present.
- Phase/receipt consistency: each advanced phase requires the receipts from all preceding external actions.
- Candidate immutability and monotonic phase transitions are enforced in store methods and transaction predicates; a CHECK constraint alone cannot enforce cross-row history.
- Foreign keys use `ON DELETE RESTRICT`; server identity and rotation history must not disappear while operations are recoverable.

The migration must be compatible with the repository's PostgreSQL 19 target and existing migration runner. It must not add a trigger that bypasses the registry's transactional state transition.

### Atomic registry commit

The transition that changes the accepted credential is one PostgreSQL transaction:

1. Lock the `server_instances` row and the matching rotation operation.
2. Verify operation ID, server ID, expected generation, target generation, immutable candidate digest, current phase and valid lease/fencing token.
3. Recheck server status, zero players, no unexpired allocated reservations, no active allocations and no unresolved matches.
4. Require a durable process-fenced receipt and a credential-staged receipt from the enrolled helper for this exact operation and target generation.
5. Update `server_instances.admission_credential_hash`, `process_generation`, `heartbeat_sequence = 0` and `admission_credential_issued_at`.
6. Change the operation to `registry_committed` in the same transaction.
7. Commit.

No provider/helper network call occurs while this transaction is open. If the commit response is lost, the worker reads the operation and registry rows; it does not generate a new candidate or guess whether the commit happened.

## Rotation state machine

The worker processes one operation using a renewable lease and a fencing token. Every helper call uses the stable `operation_id` and target generation as its idempotency identity.

1. **`prepared`** — candidate generated once; digest and encrypted candidate persisted. The server registry is unchanged.
2. **`process_fenced`** — helper confirms the old process is stopped and cannot restart under the old generation. A stale heartbeat or a database status change is not proof of process fencing.
3. **`secrets_staged`** — helper validates and decrypts the signed HPKE envelope, encrypts the candidate for systemd credentials and durably stages it. The old process remains stopped; the staged credential is not yet active.
4. **`registry_committed`** — atomic transaction above advances the registry digest and generation. The old credential is now rejected by the backend.
5. **`credential_activated`** — helper activates the staged systemd credential for the next process start.
6. **`start_requested`** — helper confirms start was requested idempotently for the target generation.
7. **`ready`** — backend observes a fresh authenticated heartbeat using the new credential and exact target generation, and helper inspection confirms the target process is ready.

Retry states are `retry_wait` and `dead_letter`. `recovery_required` means automatic progress is unsafe and operator action is required. `cancelled` is permitted only before registry commit and only after the helper proves no replacement process can start with the staged candidate.

After `registry_committed`, do not roll back by restoring the old hash. The old credential is revoked. Recovery must move forward through a controlled replacement generation or explicit operator recovery procedure.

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

The envelope binds protocol version, operation ID, server instance ID, recipient helper key ID, expected and target generation, issue/expiry times, HPKE encapsulated key and ciphertext, plus backend signing key ID and signature. HPKE `info` and AEAD AAD bind the server, operation, generation and recipient key identity. The exact canonical serialization and signature input must be specified byte-for-byte before implementation; signing ad-hoc JSON serialization is not acceptable.

HPKE encryption does not itself provide durable replay protection or operation idempotency. Those are enforced by the helper journal and backend state machine. The helper rejects a wrong server/key/generation, invalid signature, expired new envelope, invalid ciphertext, stale generation, or operation ID reused with a different envelope digest.

The helper's X25519 private key and Ed25519 private key are distinct. Do not assume an X25519 key can be stored or used directly by TPM2 without a platform-specific implementation and validation.

### VPS enrollment and helper identity

- Enrollment uses a short-lived, single-use token bound to one `server_instance_id`; it is not the Community Agent pairing code.
- The helper generates its own signing and HPKE key pairs locally. Private keys never leave the VPS.
- The helper proves possession by signing a fresh backend challenge containing a nonce, server ID, public keys/key IDs and expiry.
- Backend verifies token freshness, one-time consumption, signature and proof of possession before registering the public keys as pending.
- A test envelope and signed receipt must succeed before the recipient key becomes active.
- Key replacement requires proof by the current signing key and proof of possession by the new key, followed by a test delivery. If the old key is lost, use a controlled operator re-enrollment flow after fencing the old process/key; do not trust a replacement key solely because the Agent delivered it.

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

The local journal is durable across helper restarts and records operation ID, server ID, target generation, envelope digest, phase, monotonic receipt sequence, helper key ID and timestamps. It never records plaintext credentials or private keys.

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
2. Write migration 057 only after reviewing this document against the migration runner and existing PostgreSQL test harness; do not modify migrations 022 or 027.
3. Implement the PostgreSQL rotation store and concurrency/transaction tests.
4. Replace the direct registry mutation endpoint with an idempotent durable-operation API; do not return a newly generated credential from an unjournaled path.
5. Implement the credential worker, envelope signing/HPKE delivery and helper enrollment contract.
6. Implement the root helper and systemd integration behind a disabled-by-default feature gate.
7. Run PostgreSQL 19 migration, recovery, protocol and real VPS systemd tests.
8. Enable production rotation only after review and explicit operational approval.

## Official references

- RFC 9180, *Hybrid Public Key Encryption*: https://www.rfc-editor.org/rfc/rfc9180.html — HPKE construction, algorithm identifiers, `info` and AEAD AAD binding, and X25519/HKDF/AES-GCM suite definitions.
- systemd, *Credentials*: https://systemd.io/CREDENTIALS/ — system/service credential model and encrypted credential handling.
- systemd.exec 250: https://www.freedesktop.org/software/systemd/man/250/systemd.exec.html — `LoadCredentialEncrypted=` behavior and service credential access.
- systemd-creds: https://www.freedesktop.org/software/systemd/man/latest/systemd-creds.html — `encrypt` input/output behavior, host key and TPM2 key protection modes.

These references define primitives and systemd behavior; they do not prove that the project's future helper implementation is secure. That requires implementation review and tests on the target VPS environment.
