# Community Agent Installation Identity, Secure Storage and Recovery Audit

**Status:** Source audit and proposed security/recovery contract; no implementation.
**Backend ref:** `fix/community-agent-owner-api`.
**Agent ref:** `feature/community-agent-control-plane`.
**Approved topology:** one logical Agent installation per VPS/host, managing zero or more child `communityServerId` instances.
**Execution boundary:** No Go build/tests, filesystem/OS credential-store tests, cryptographic interoperability tests, database operations, migrations, or runtime changes were performed.

## 1. Executive result

The inspected Go Agent package is a transport-only client and is explicitly documented as not deployable. It does not implement a persistent installation identity, asymmetric installation key, protected credential storage, boot-time identity recovery, clone detection/reset, supervisor, or command journal.

The current Backend owner-API branch is also still on the previous identity boundary: enrollment creates one `community_servers` row and one Agent credential; authentication resolves a bearer credential directly to one `communityServerId`. The enrollment request carries a pairing code, idempotency key and client-generated bearer credential, but no `installationId`, public key or proof-of-possession signature.

This is a confirmed contract mismatch with the approved parent-installation / child-server topology. Do not implement storage or enrollment changes in isolation against the old one-credential-per-server assumption.

## 2. Inspected source and evidence

Agent branch `feature/community-agent-control-plane`:
- `community-agent/README.md`
- `community-agent/internal/protocol/client.go`
- `community-agent/internal/protocol/types.go`
- `community-agent/go.mod`

Backend branch `fix/community-agent-owner-api`:
- `docs/architecture/069-community-agent-installation-identity.md`
- `docs/architecture/078-community-agent-durable-command-journal-crash-recovery-audit.md`
- `src/community-server-owner-http-handler.ts`
- `src/postgres-community-agent-store.ts`

The Go README says the package implements only the v1 HTTPS protocol client and does not persist credentials, install a service, launch/stop game servers or deduplicate commands. The inspected Go client holds the bearer credential in the in-memory `Client.credential` field. Its enrollment DTO contains only `protocolVersion` and `pairingCode`; its response expects the Backend to return the bearer credential. No installation-key, local-state, key-store, file-permission, systemd-credential or clone-reset implementation is present in these reviewed files. The module has no third-party Go dependencies.

The current Backend branch expects a client-generated credential and persisted enrollment idempotency key, stores only the credential digest, and returns server/credential identifiers. Its Store's `authenticateAgent` maps the bearer token digest to one server and credential. The current enrollment transaction inserts one server and one credential. No installation public-key registration or signature verification is present in the inspected path.

This is a bounded source audit of the named files, not proof that no related code exists anywhere else in every branch or deployment.

## 3. Requirement-by-requirement status

| Area | Inspected evidence | Result |
|---|---|---|
| Stable random `installationId` | No field or local identity store in reviewed Go DTO/client | Not implemented |
| Asymmetric key generation | No key-generation or signing code in reviewed Agent files | Not implemented |
| Private-key protection | No OS secret-store, protected file or systemd credential integration in reviewed Agent files | Not implemented |
| Public-key registration | Backend enrollment has no public-key field | Not implemented |
| Proof of possession | No enrollment challenge/signature verification in reviewed flow | Not implemented |
| Durable enrollment retry tuple | Old Go client sends neither idempotency key nor client-generated credential | Not implemented in Agent |
| Credential persistence | README explicitly says credentials are not persisted | Not implemented |
| Reboot recovery | No service installer/startup recovery path in reviewed package | Not implemented |
| Image clone reset | No first-boot identity reset or clone handling | Not implemented |
| Local-state-loss recovery | Backend architecture specifies revoke/re-pair, but no installation-level recovery API exists | Design only |
| Detach/revoke without deleting server records | Existing credential revoke/rotate is per-server; installation-level detach is absent | Requires redesign |
| Multi-server attachment | Current credential resolves to one server | Not implemented |

## 4. Target identity and cryptographic contract

The approved target architecture remains:
- one logical installation record per Agent installation;
- one random UUID `installationId`, generated locally and persisted once;
- one asymmetric key pair generated locally for that installation;
- private key never leaves the host;
- Backend stores the public key and binds it to an owner established by the one-time pairing challenge;
- one installation may own/manage zero or more child server instances;
- every Agent operation names a child `communityServerId`, and Backend verifies that the child is attached to the authenticated installation;
- owner authorization remains based on the authenticated Backend account/session and database ownership, never a caller-supplied owner ID or possession of an installation UUID.

### 4.1 Proof-of-possession requirements

A public key registration alone is insufficient. Enrollment must demonstrate that the Agent possesses the corresponding private key. The protocol design must specify:
- a versioned signature algorithm and key encoding;
- canonical signed bytes, including protocol version, Backend origin/audience, installation ID, pairing challenge ID or nonce, enrollment idempotency key, and expiry/context;
- one-time nonce/challenge consumption and replay rejection;
- key ID/fingerprint derivation and key rotation semantics;
- signature verification failure behavior and rate limits;
- key revocation and recovery semantics.

Do not sign an ambiguously serialized JSON object. Define canonical encoding and test cross-language vectors before shipping. Do not invent an algorithm or key format in a migration before the protocol is reviewed.

An installation UUID is an identifier, not a secret and not an authenticator. Knowledge of it must never authorize enrollment recovery, key rotation, ownership transfer or server attachment.

### 4.2 Bearer credential relationship

The current `psza_` bearer credential is installation-scoped in the target model, not child-server-scoped. Backend must authenticate the installation first, then authorize the explicit child server for each operation. A credential must not authorize a child attached to another installation.

Prefer a clear separation between:
- installation key used for proof of possession and sensitive identity operations;
- revocable installation access credential used for routine HTTPS authentication;
- per-child authorization checked on every heartbeat, poll, ACK and result.

Do not silently reinterpret an existing per-server credential as an installation credential. A versioned protocol migration and explicit re-enrollment/attachment flow are required.

## 5. Local secret storage and boot recovery requirements

No storage implementation is present in the inspected Agent package. Before implementation, choose and document supported deployment environments and their security properties.

For Linux VPS deployments:
- generate identity only after installation on the target host, never while building a golden image;
- create a dedicated unprivileged service account;
- restrict identity/key files and parent directories to the service account; reject symlinks and unsafe ownership/permissions;
- use atomic file replacement and fsync semantics for state transitions where files are used;
- keep private key material separate from the command journal and ordinary configuration;
- use systemd credential facilities or another explicitly selected secret-protection mechanism where compatible with the deployment model; document whether the secret is encrypted at rest and what protects the decryption key;
- never print credentials, private keys, pairing codes or signed enrollment payloads to logs, crash reports or diagnostics;
- fail closed on malformed, truncated, permission-weakened or inconsistent identity state; do not silently generate a replacement identity on every boot;
- use a transactional local journal for enrollment retry and command recovery, with schema versioning and tested durability.

A systemd credential mechanism does not automatically provide hardware-backed protection against a privileged host administrator or a copied disk image. State the threat model honestly. If the VPS provider offers no trusted hardware root/attestation, software-only protection cannot prove that the key exists on only one physical host.

The exact key-storage mechanism remains an implementation decision. Do not claim that ordinary file permissions, encryption with a key stored beside the ciphertext, or a systemd unit alone prevents disk-image cloning.

## 6. Enrollment state machine and lost-response recovery

The Agent must persist the complete enrollment retry tuple before the first request:
- random installation ID;
- private key and corresponding public-key fingerprint;
- pairing code or a safely recoverable protected representation while enrollment is pending;
- enrollment idempotency key;
- client-generated installation credential;
- exact protocol version and Backend origin/audience;
- canonical request fingerprint.

After a timeout or lost HTTP response, retry the exact same tuple. Do not generate a new credential, key pair or idempotency key for an uncertain request. Backend must return the same logical installation result for an exact retry and conflict on a changed payload under the same key.

Once enrollment is confirmed, persist the returned installation and credential identifiers before enabling normal polling. Remove the pending pairing secret only after the confirmed state is durable. Never store plaintext secrets in the ordinary command journal.

The current Backend enrollment recovery pattern is useful as a precedent, but it currently creates a server+credential pair and does not enroll a parent installation or verify an installation key.

## 7. Clone, snapshot and restore semantics

A full-disk image can copy the installation UUID, private key, bearer credential and journal. A software-only identity cannot distinguish two simultaneously running copies that possess identical state.

Required lifecycle:
1. Golden image is created before Agent enrollment, with no installation identity, private key, bearer credential, pairing code or enrolled journal.
2. First boot generates a fresh identity only after confirming that no enrolled identity exists.
3. An explicit image-preparation/reset command removes enrollment secrets and local installation identity before an image is captured for reuse.
4. Reset must require a deliberate administrative action and must not run automatically on every ordinary reboot.
5. A copied enrolled disk must not be allowed to silently register a second active logical installation using the copied identity.
6. If two copies use the same key, Backend can detect conflicting sessions, sequence/generation anomalies or concurrent activity, but this is detection/fencing—not proof of physical uniqueness.
7. Owner recovery revokes/fences the old installation credential and key, then enrolls a replacement installation through an authenticated pairing flow. The owner must be warned that an old clone with copied secrets may remain dangerous until revocation reaches Backend.

Restoring the same VPS from its own backup may preserve identity, but concurrent execution of the original and restored copy is a duplicate-identity incident. Define an explicit recovery/fencing procedure; do not infer that a changed IP, hostname or MAC address proves a new or old machine.

No hardware fingerprinting based on MAC address, hostname, CPU serial, disk serial or IP address should be used as the installation identity.

## 8. Local-state loss and credential/key rotation

If local state is lost, Backend must not reveal or reconstruct the plaintext bearer credential or private key. The safe baseline is:
- owner authenticates to Backend;
- owner revokes the old installation credential/key;
- Backend fences the installation and cancels or marks active commands with correct execution-uncertainty outcomes;
- owner creates a new pairing challenge;
- replacement Agent generates a new installation ID/key pair and enrolls;
- owner explicitly reattaches or provisions child server records under the new installation, subject to ownership checks and audit.

Do not delete owner-visible server records merely because an installation credential is revoked or rotated. Server records, installation identity, credentials and child attachments are separate lifecycle entities.

The target API must define whether an installation can be detached while retaining its child server records in an unassigned state, and whether reattachment requires a fresh owner confirmation. It must also define whether key rotation preserves installation ID and how old-key overlap is fenced. These details are not established by current code and must be specified before schema/API implementation.

## 9. Backend data and authorization implications

The approved relational direction remains a parent `community_agent_installations` entity with child `community_servers` linked to it. Expected security invariants:
- installation ID unique within the agreed global namespace;
- public-key identity and active/revoked lifecycle represented separately from child server state;
- installation credentials reference the installation, not a child server;
- child attachment checks are enforced in Store transactions, not only in HTTP handlers;
- owner authorization is derived from authenticated session and persisted owner relationship;
- every command, heartbeat, poll, ACK, result and audit event is scoped to an explicit child server;
- credential/key revocation fences all child operations for that installation;
- attachment/detachment and ownership transfer are explicit audited state transitions;
- uniqueness and concurrency constraints cover duplicate enrollment and simultaneous attachment changes.

Do not author a migration yet. Audit 072 established unresolved migration-history divergence (057/067 semantic duplicate and 058 lease migration only on the old feature branch; versions 059–066 not found in inspected refs). Actual target database migration ledgers have not been queried. First reconcile supported branch histories and target ledgers, then review backfill and transaction/lock order for installation-parent conversion.

## 10. Required tests and release gates

### Agent local tests
- identity and key generated once and survive process restart/reboot;
- private key never appears in logs, journal rows or diagnostics;
- file ownership/permissions and symlink handling fail closed;
- interrupted atomic writes recover old or new complete state, never partial identity;
- enrollment exact retry after lost response;
- same idempotency key with changed key/credential/payload is rejected;
- malformed or corrupted identity state blocks network enrollment until operator recovery;
- clone-reset clears all enrolled secrets and creates a new identity only when explicitly invoked;
- ordinary reboot does not reset identity;
- journal backup/restore and concurrent Agent process startup are safe or explicitly rejected.

### Backend PostgreSQL 19 / protocol tests
- proof-of-possession success, invalid signature, wrong audience, expired/replayed nonce;
- concurrent enrollment attempts for one pairing challenge;
- exact lost-response retry and changed-payload conflict;
- revoked key/credential cannot authenticate any child;
- child attached to another installation is rejected;
- owner A cannot attach/detach owner B's child;
- detach/revoke preserves owner server records and produces complete audit;
- key rotation and credential rotation have deterministic idempotent recovery;
- duplicate installation activity is fenced according to explicit policy;
- all transaction paths preserve the reviewed server/installation-first lock order and test multi-replica races.

### End-to-end release gate
No production release until Agent installer, protected identity storage, enrollment PoP, multi-child authorization, durable command journal, supervisor/recovery, clone-reset, revocation/re-enrollment and crash-point tests all exist and pass on supported Linux VPS environments. CI evidence must be inspected; source-level review is not execution evidence.

## 11. Audit conclusion

**Confirmed:** the reviewed Go Agent is transport-only and non-deployable; it has no durable identity, key management, credential persistence or clone recovery. The current Backend enrollment/authentication model is per-server credential based and has no installation public-key proof.

**Target decision:** preserve one installation per VPS, one-to-many child servers, installation-scoped authentication, child-scoped operations, owner-session authorization and explicit revoke/re-pair recovery.

**Not established:** physical VPS uniqueness, hardware-backed key protection, production behavior, actual filesystem durability, successful builds/tests, or any live deployment state.

No runtime code, migration, schema, workflow, database or production service was changed by this audit. No tests were executed.
