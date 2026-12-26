# Community Agent Installation v2 — Cross-Layer Contract

Status: **design specification; not implemented**.
Target topology: one VPS/host = one logical Agent installation; one installation = zero or more managed game-server instances.
Scope: owner-operated Community Dedicated Servers only. Official matchmaking infrastructure is explicitly out of scope.

This document turns the approved installation identity and multi-server topology into a cross-layer contract for PostgreSQL, Backend HTTP, Linux Agent and Server Manager. It does not authorize a migration, deployment or compatibility break.

## 1. Non-negotiable identity boundaries

| Entity | Identity | Owns / scopes |
|---|---|---|
| Owner account | Backend-authenticated account ID | Ownership of installations and child servers |
| Agent installation | Random UUID `installationId` plus an Ed25519 public key | One Agent installation on one VPS/host environment |
| Installation credential | Random 256-bit bearer secret; Backend stores SHA-256 digest only | Authenticates one installation |
| Managed server instance | Existing `communityServerId` UUID | One game-server configuration/process lifecycle |
| Process generation | Random UUID per child process generation | Fences stale process reports and commands |

Rules:

- Never derive identity from hostname, IP, MAC, CPU/disk serial, cloud metadata or a user-supplied owner ID.
- An installation credential never implies ownership of an arbitrary `communityServerId`.
- A child server belongs to exactly one installation. An installation may temporarily have zero child servers.
- Each heartbeat, poll, ACK and result is scoped to one explicit child `communityServerId`.
- Owner-session routes authorize through the authenticated Backend account; Agent routes authorize through installation credential plus the child-to-installation relationship.
- Commands, process generations, heartbeat sequence, server telemetry and server audit remain child-instance scoped.
- Credential rotation/revocation and installation lifecycle are installation-scoped.
- Official matchmaking server credentials and player identity are not reused here.

## 2. PostgreSQL target model

Names below are logical contract names. Final SQL types, indexes and constraints must be reconciled against the complete migration registry and current schema before a migration is authored.

### 2.1 `community_agent_installations`

Required logical fields:

- `installation_id UUID PRIMARY KEY`
- `owner_account_id TEXT NOT NULL`
- `display_name TEXT NOT NULL` — mutable label, not an identity input
- `public_key BYTEA NOT NULL` — Ed25519 public key, exact 32-byte encoding
- `key_algorithm TEXT NOT NULL CHECK (key_algorithm = 'ed25519')`
- `protocol_version SMALLINT NOT NULL`
- `state TEXT NOT NULL` — initially `active` or `revoked`
- `created_at TIMESTAMPTZ NOT NULL`
- `last_seen_at TIMESTAMPTZ`
- `revoked_at TIMESTAMPTZ`

Required constraints:
- unique pair `(installation_id, owner_account_id)` for composite child ownership references;
- revoked state and `revoked_at` must agree;
- public-key length and algorithm are checked;
- installation ownership is immutable in ordinary Agent operations. Transfer is a separate owner-authorized workflow.

### 2.2 `community_agent_credentials`

Change the identity boundary from child server to installation:

- `credential_id UUID PRIMARY KEY`
- `installation_id UUID NOT NULL REFERENCES community_agent_installations`
- `token_digest BYTEA NOT NULL UNIQUE` with exactly 32 bytes
- `created_at`, `last_used_at`, `revoked_at`

Initial policy: at most one active credential per installation. Rotation must revoke/fence the previous credential and activate the replacement in one transaction. Do not retain plaintext tokens in PostgreSQL, logs, audit payloads or error messages.

### 2.3 `community_servers`

Add `installation_id` as the parent link. During migration it must first be nullable to support a verified backfill; it becomes NOT NULL only after every existing active and revoked row has a deterministic mapping.

Where `owner_account_id` remains on `community_servers`, enforce owner consistency in PostgreSQL, preferably with a composite foreign key from `(installation_id, owner_account_id)` to the installation's corresponding unique key. Do not rely solely on a TypeScript pre-check.

A child server may be disabled/revoked independently. Installation revocation must fence all child servers in one transaction or through a durable revocation state checked by every Agent operation.

### 2.4 Enrollment and rotation idempotency

Enrollment records must persist enough non-secret evidence to make a retry deterministic:

- idempotency key UUID, unique in the installation-enrollment scope;
- installation ID and credential ID;
- pairing challenge ID;
- request digest (SHA-256 of canonical, non-secret request fields plus credential digest);
- created/expiry timestamps and terminal status.

Do not store the pairing code, plaintext credential or private key. A repeated key with the same request digest returns the same installation/credential identifiers. The same key with a different digest returns conflict. A retry after the pairing challenge was consumed must be resolved by looking up the idempotency record before attempting to consume the challenge again.

Credential rotation uses a separate installation-scoped idempotency record. Rotation and revocation must be transactionally fenced against heartbeat, poll, ACK and result operations.

### 2.5 Keep child-instance tables child-scoped

Do not move these tables to installation scope:

- `community_server_commands`
- `community_agent_process_generations`
- `community_server_audit_events`

Their existing per-`community_server_id` idempotency, process-generation and audit semantics remain valid. An installation-level audit stream may be added separately for enrollment, key rotation, installation revoke and transfer; it must not replace child command audit.

## 3. Enrollment v2 wire contract

Endpoint: `POST /v2/community-agent/enroll`.

The owner first creates a short-lived one-time pairing challenge through an authenticated Manager/Backend session. The pairing challenge binds to the owner account on the Backend. It does not create a child server.

Before the first network request, Agent must durably persist:
- generated `installationId`;
- Ed25519 private/public key pair;
- generated 32-byte random `agentCredential`;
- UUID `enrollmentIdempotencyKey`;
- pairing code;
- exact serialized request or all fields needed to reproduce byte-identical request semantics.

The private key and bearer credential must be stored in a protected local state file/secret store. On Linux, use a dedicated service account, restrictive directory permissions and file mode 0600; ensure atomic write, fsync and directory fsync before sending the request. Never overwrite an existing enrolled identity during ordinary bootstrap. After a confirmed successful response, atomically replace the pending state with the enrolled state and remove the pairing code and any no-longer-needed enrollment request material; fsync the replacement and parent directory. Do not claim secure physical erasure on flash storage.

Request JSON (exact keys; no owner/account ID):

```json
{
  "protocolVersion": 2,
  "installationId": "UUID",
  "enrollmentIdempotencyKey": "UUID",
  "pairingCode": "pszp_...",
  "agentCredential": "psza_...",
  "keyAlgorithm": "ed25519",
  "publicKey": "base64url-encoded-32-byte-public-key",
  "proof": "base64url-encoded-64-byte-Ed25519-signature"
}
```

Proof-of-possession input is UTF-8 bytes of the following exact newline-delimited canonical string, with no trailing newline:

```
psz-agent-enroll-v2
2
{installationId-lowercase}
{enrollmentIdempotencyKey-lowercase}
{lowercase-hex-SHA256(pairingCode-UTF8)}
{lowercase-hex-SHA256(agentCredential-UTF8)}
{lowercase-hex-SHA256(publicKey-raw-32-bytes)}
```

Backend verifies the signature against the supplied Ed25519 public key before creating records. Backend derives owner identity exclusively from the valid pairing challenge. Backend stores only the credential digest and public key.

Successful response (201 on first creation; 200 on exact idempotent retry):

```json
{
  "protocolVersion": 2,
  "installationId": "UUID",
  "credentialId": "UUID",
  "state": "active"
}
```

The response never returns the bearer secret: Agent generated and persisted it before the request. Agent must verify the returned IDs match its durable pending state before marking enrollment complete. It then atomically transitions local state from pending to enrolled, removes the one-time pairing code from the active state, and fsyncs the state file and containing directory before reporting enrollment complete to the service manager.

Failure semantics:
- invalid/expired/consumed challenge without matching idempotency record: 401;
- same idempotency key with different canonical request digest: 409;
- malformed fields/signature: 400;
- revoked owner/installation or policy denial: explicit 403/409;
- transient Backend/database failure: 5xx; Agent retains the exact pending tuple and retries with bounded backoff.
- Do not delete pending local state on timeout, connection reset, 5xx or malformed response. The owner must explicitly reset/revoke if local state is lost.

## 4. Owner creates child server instances separately

Enrollment creates an installation only. It does not create a game-server instance.

A session-authenticated owner operation creates a child server under an installation they own. The Backend must check the installation is active and owned by the authenticated session in the same transaction that inserts the child.

Conceptual endpoint: `POST /v2/community-agent/installations/{installationId}/servers`.

Request contains only child display/configuration fields accepted by the Manager contract. It must not accept `ownerAccountId`, `installationOwnerId`, credential digests, process generation or trusted runtime state from the client.

Response returns the new `communityServerId` and a safe child configuration reference. The Agent discovers/reconciles its assigned child list through an installation-authenticated endpoint; Manager remains the owner-authorized control surface.

The exact server configuration schema and secrets-delivery mechanism require a separate review. Do not put RCON passwords, Steam credentials or arbitrary shell commands into this enrollment contract.

## 5. Agent-to-Backend child-scoped API

Agent authenticates with the installation bearer credential over HTTPS. Backend authentication returns `{ installationId, credentialId }`, never a default `communityServerId`.

Use explicit child-scoped routes in v2:

- `POST /v2/community-agent/instances/{communityServerId}/heartbeat`
- `POST /v2/community-agent/instances/{communityServerId}/commands/poll`
- `POST /v2/community-agent/instances/{communityServerId}/commands/{commandId}/ack`
- `POST /v2/community-agent/instances/{communityServerId}/commands/{commandId}/result`
- `GET /v2/community-agent/instances` — list only child instances attached to the authenticated installation; bounded and paginated.

For every child-scoped operation, Backend must validate in the same database transaction:
1. bearer token digest matches an active credential;
2. credential belongs to an active installation;
3. installation is not revoked;
4. requested child server belongs to that exact installation;
5. child server is not revoked/disabled;
6. process-generation, sequence, command state, lease and idempotency checks pass for that child.

A guessed or foreign `communityServerId` must return a non-disclosing not-found/authorization result and must not reveal whether another owner's server exists. Do not first authorize by credential and then perform an unscoped child update in a separate transaction.

For heartbeat/poll/ACK/result, retain the current transaction-locking discipline: lock the installation/credential and target child in a consistent global order. All code paths that revoke credentials or installations must use the same order to avoid deadlocks. Lock child command rows only after the identity/child ownership check.

The exact v2 response schemas should preserve existing safe heartbeat and command fields where possible, but all requests must identify the target child explicitly. Do not infer a child from the installation credential.

Canonical lock order for operations touching these rows is: installation row → credential row → child server row → child command row. Any transaction that touches only a suffix of this order may do so, but no code path may acquire an earlier lock after a later one. Installation revoke/credential rotation, heartbeat, poll, ACK and result must follow this order. Owner-only child updates must not take locks in the reverse order. Deadlock/retry tests must cover concurrent heartbeat vs revoke, poll vs rotation, and child command result vs installation revoke.

## 6. Linux Agent runtime contract

The Agent process is installation-scoped. It owns:
- installation ID, private key and bearer credential;
- one supervisor registry for zero or more child server instances;
- reconciliation loop for the Backend's assigned child list;
- per-child process generation, heartbeat sequence, process state and command execution state.

Each child entry has its own `communityServerId`, local configuration reference, systemd unit/process identity and process generation. A command received for child A must never be dispatched to child B. Command result and audit correlation must retain the same child ID and generation.

The current single-server Go `Config.CommunityServerID` contract must be replaced with an installation config plus a child-instance registry. Do not simply loop over the old single-server config while sharing one process generation or heartbeat sequence.

Installation identity survives game-server restart/recreation. A child process restart creates a new process generation only for that child. Removing a child does not rotate the installation credential. Revoking the installation fences every child.

Golden images must not contain an enrolled identity. A cloned disk must run an explicit identity-reset flow before it can contact the Backend as the original installation. A copied key cannot prove unique physical hardware; do not claim perfect clone prevention without trusted hardware/provider attestation.

## 7. Server Manager contract

Manager is owner-session authenticated, not Agent-credential authenticated.

Required user workflow:
1. create a one-time pairing challenge for a VPS installation;
2. install/run Agent and complete v2 enrollment;
3. show the enrolled installation and its last-seen/health state;
4. create zero or more child server instances under that installation;
5. show each child's independent lifecycle, process state, heartbeat freshness and command history;
6. allow child-level start/stop/restart/update operations;
7. allow installation-level credential rotation and revoke;
8. installation revoke must clearly warn that all child instances become disconnected/fenced.

Manager must not expose private keys, bearer credentials, token digests or pairing secrets after their one-time display. Server-level commands remain child-scoped; credential rotation/revoke remains installation-scoped.

## 8. Revocation, rotation and concurrency invariants

- Installation revoke is irreversible for that installation identity. Re-enrollment after local identity loss creates a new installation after explicit owner action.
- Revocation transaction marks installation revoked, revokes active credentials, and fences/marks child servers unavailable. Every Agent operation checks installation state, so delayed propagation cannot authorize work.
- Credential rotation requires proof of possession of the installation private key plus owner-session authorization (or a separately approved recovery flow). Old credential is fenced atomically when the new credential becomes active.
- No implicit owner transfer. Transfer requires explicit old-owner authorization and new-owner acceptance, with a separately audited transaction.
- Concurrent exact enrollment retries return one result; conflicting retries do not consume another pairing challenge.
- Concurrent child creation must enforce owner/install relationship at database level.
- Lock order must be documented and consistent across heartbeat, poll, ACK, result, credential rotation and installation revoke.
- Existing per-child command idempotency and process-generation fencing remain mandatory.

Runtime bearer-token proof-of-possession on every request is not part of this initial contract. HTTPS, high-entropy credential storage, installation-level credential rotation and strict child scoping are required. A per-request signature/DPoP scheme is a separate threat-model decision, not something to imply is already implemented.

## 9. Safe migration and rollout sequence — no version numbers assigned

Do not allocate SQL migration numbers until the complete canonical migration ledger and actual target database history are reconciled.

1. Freeze and inventory the exact current schema, constraints, grants, indexes and migration checksums on each target environment using the read-only baseline audit.
2. Add installation parent and installation-scoped credentials additively; keep the existing child credential relation during a compatibility window.
3. Define a deterministic backfill: each existing community server with an active credential receives a distinct legacy installation; preserve server IDs, owner IDs, command IDs, process-generation history and audit references. Never group existing servers into one installation based on labels, IPs or hostnames.
4. Backfill `community_servers.installation_id`; verify every server maps to exactly one installation and owner IDs agree.
5. Add database constraints and indexes only after rehearsal on representative PostgreSQL 19 data; use bounded/low-lock strategies where required.
6. Deploy Backend dual-read/dual-auth compatibility only if both old and v2 credentials can be safely distinguished. Do not let a v1 credential address multiple children.
7. Release Agent v2 with durable enrollment state and multi-child supervisor; release Manager installation-first workflow.
8. Migrate/re-enroll owners explicitly where needed; verify child-by-child heartbeat, poll, ACK, result and revocation.
9. Only after evidence, stop accepting v1 enrollment and remove the old credential-to-server relation in a separately reviewed migration.
10. Maintain a tested rollback path at every stage. Never roll back by deleting installation identity or command/audit history.

No production migration is authorized by this document.

## 10. Required verification matrix

### Enrollment and cryptography
- valid Ed25519 proof succeeds; wrong key, malformed key, altered pairing code, altered token and altered installation ID fail;
- exact same idempotency request after response loss returns the original IDs and never creates a second installation;
- same idempotency key with any changed field conflicts;
- concurrent duplicate requests create exactly one installation and credential;
- expired/consumed challenge cannot create another installation;
- Backend never returns or logs the bearer secret.

### Ownership and isolation
- owner A cannot attach a child to owner B's installation;
- Agent A cannot heartbeat, poll, ACK or report result for a child under installation B;
- revoked installation and revoked credential reject every Agent endpoint;
- one installation can manage multiple child servers with independent heartbeat sequence and process generation;
- child A restart does not invalidate child B's process generation;
- installation revoke fences every child and in-flight command safely.

### Operations and migration
- lost Agent disk state follows explicit revoke/re-enroll; no secret recovery endpoint exists;
- clone/reset behavior is documented and tested;
- existing server rows backfill one-to-one without changing child IDs or audit history;
- PostgreSQL 19 tests cover uniqueness, foreign keys, transaction locks, rollback and concurrent operations;
- Linux tests cover durable pending enrollment state, permissions, atomic write, fsync, retry after timeout and multi-child dispatch;
- Manager tests cover owner scoping, installation lifecycle and child lifecycle independently.

## 11. Implementation gates

This specification is ready for cross-layer review only. Before implementation:
- review the exact enrollment signature canonicalization in both Go and Node test vectors;
- approve the local secret-storage and identity-reset model;
- agree whether installation public-key proof is required for credential rotation and recovery, and finalize the owner recovery UX;
- finalize the child configuration delivery contract;
- reconcile migration history and baseline evidence;
- prepare API compatibility and staged rollout plan.

No code, SQL migration, live VPS behavior, production readiness or CI result is claimed here.


## 12. Source compatibility audit — 2026-12-26

Audited against the Backend/Go Agent source on PR #154's integration branch, `integration/backend-full-with-steam-openid` (PR head recorded as `5e755babdf9d2e81a929f55716534a72a0987fcc`). This section records source facts and the implementation delta only. It does not change or authorize runtime code.

### 12.1 Backend HTTP contract — current source

| Source | Current v1 behavior | Required v2 change |
|---|---|---|
| `src/community-agent-http-handler.ts` — `AgentIdentity` | `{ communityServerId, credentialId }` | Authentication result becomes `{ installationId, credentialId }`; child ID comes from each child-scoped route. |
| Same file — route dispatch | `/v1/community-agent/enroll`, `heartbeat`, `commands/poll`, command `ack/result` routes | Add separate v2 routes. Do not silently reinterpret v1 paths or v1 payloads. |
| Same file — pairing create | `POST /v1/community-agent/pairing-challenges` accepts `serverLabel` | Pairing challenge must bind to an owner and installation-enrollment intent, not pre-create a child server. Define a v2 owner-session route/payload. |
| Same file — enrollment | Requires exact body `{ protocolVersion: "1", pairingCode }`; Backend generates token and returns `communityServerId`, `credentialId`, `agentCredential` | Accept numeric protocol version 2 and the installation ID, idempotency key, Agent-generated credential, Ed25519 public key/algorithm and proof. Return IDs/state only; never return the bearer secret. |
| Same file — heartbeat/poll/ACK/result | Child is inferred from authenticated credential; no child ID in route | Use explicit `/v2/community-agent/instances/{communityServerId}/...` routes and validate installation-child membership in the same transaction as the operation. |
| Same file — owner server API | Existing owner list and public-listing update routes are server-scoped | Add owner-session-authorized installation creation/listing and child creation/lifecycle operations. Keep owner routes distinct from Agent bearer-authenticated routes. |

### 12.2 Backend persistence — current source

In `src/postgres-community-agent-store.ts`:

- `insertPairingChallenge()` persists `account_id` and `server_label`.
- `redeemPairingChallenge()` locks and consumes the pairing challenge, inserts a new `community_servers` row, then inserts a credential row keyed by `community_server_id` in the same transaction. Enrollment therefore creates a child server and its credential together.
- `authenticateAgent()` joins `community_agent_credentials.community_server_id` to `community_servers` and returns `{ communityServerId, credentialId }`.
- `heartbeat()`, `pollCommand()`, `acknowledgeCommand()` and `reportCommandResult()` all accept that server-scoped identity and lock/update the child server and its command rows.

Required Backend/persistence delta:

1. Add installation and installation-credential persistence; make the credential authenticate an installation, not a child.
2. Make pairing challenge consumption create an installation only. It must not insert `community_servers`.
3. Persist enrollment idempotency before consuming/rejecting a retry against an already-consumed pairing challenge. Exact retries must return the original identifiers; changed request digests must conflict.
4. Add owner-authorized child creation under an installation, with owner/installation consistency enforced by PostgreSQL constraints, not only application checks.
5. Change Agent store methods to accept installation identity plus explicit child ID. Each transaction must verify active credential → active installation → active child membership, then preserve existing child-local process-generation, heartbeat, command lease and idempotency checks.
6. Apply one lock order consistently: installation → credential → child server → child command. Add concurrency tests for heartbeat/revoke, poll/rotation and result/revoke.
7. Keep child commands, process generations and server audit records child-scoped. Add installation-level audit records for enrollment, rotation, revoke and transfer separately.

### 12.3 Linux Go Agent — current source

The implementation is concentrated in `agent/linux/internal/agent/agent.go` (not separate `config.go`/`client.go` files in the audited tree):

- `Config` has one `AgentCredential`, one `CommunityServerID`, one `SystemdUnit`, and one state-file path.
- `State` has one heartbeat `Sequence`, `InvocationID`, `Generation`, completed-command journal and pending command.
- `Client.heartbeat/poll/ack/result` call the v1 routes without an explicit child ID.
- `Agent.heartbeat()`, `poll()` and `processPending()` operate on that one shared state and compare returned commands against the single configured `CommunityServerID`.
- `Systemd` controls one configured unit; `Config.Validate()` currently requires the fixed `psz-dedicated-server.service` unit and fixed sudo/systemctl paths.

Required Go Agent delta:

1. Replace the single-server config with installation identity/credential/key material plus a validated child-instance registry.
2. Implement durable pending enrollment state before the first request: generated installation UUID, Ed25519 keypair, generated bearer credential, idempotency UUID, pairing challenge and reproducible request data. Persist atomically with file and directory fsync before network I/O.
3. Implement exact v2 proof canonicalization and shared Go/Node test vectors. Do not hand-roll two independently interpreted canonical formats.
4. On timeout, connection reset, 5xx or malformed response, retain the exact pending tuple and retry; never generate a new credential/key/idempotency key for the same pending enrollment.
5. On successful response, verify installation/credential IDs against pending state, then atomically transition to enrolled state and remove pairing material from active state.
6. Create a supervisor/reconciliation loop. Keep heartbeat sequence, process generation, systemd invocation, pending command and completion journal independently per child.
7. Bind every command to the same child ID from poll through ACK, execution, result and audit correlation. A command for child A must never dispatch through child B's systemd controller.
8. Replace the single fixed-unit assumption with a narrowly constrained per-child service-control design. Define how allowed unit names are provisioned and validated by the installer/sudoers policy; never accept arbitrary executable paths, shell fragments or unrestricted unit names from Backend.
9. Define safe behavior for zero children, child add/remove, child restart, installation revoke, disk clone/reset and concurrent local state updates.

### 12.4 Wire-contract and compatibility delta

| Concern | Current v1 | Required v2 |
|---|---|---|
| Protocol version | Enrollment body uses string `"1"`; runtime messages use numeric `1` | Numeric `2` consistently; reject ambiguous/coerced versions. |
| Enrollment secret | Backend creates and returns plaintext bearer token once | Agent creates and persists bearer secret before request; Backend stores digest only. |
| Proof of possession | No installation key/proof in v1 | Ed25519 proof over the exact canonical enrollment tuple. |
| Retry after response loss | No durable enrollment idempotency tuple in the v1 contract | Same key + same digest returns original IDs; same key + changed digest returns 409. |
| Child addressing | Implicit through credential | Explicit child ID on every child-scoped operation. |
| Child discovery | No installation child-list/reconciliation endpoint | Bounded, paginated installation-scoped child list. |
| Rotation/revoke | Credential is server-scoped | Installation-scoped, transactionally fenced against all child operations. |

V1 must remain an explicitly separate compatibility surface during a staged rollout. A v1 credential must never gain access to multiple child servers. Do not change the meaning of existing v1 routes or database columns in place while old Agents may still be deployed.

### 12.5 Unified implementation worklist — order and gates

**A. Contract freeze (no runtime changes):**
- Freeze exact v2 request/response schemas, route methods, status/error mapping and pagination bounds.
- Freeze Go/Node Ed25519 canonicalization test vectors and digest encoding.
- Freeze local secret storage, identity reset and per-child systemd unit provisioning model.
- Define v1/v2 negotiation and rollback behavior.

**B. Backend data and transaction layer:**
- Add installation, installation credential and enrollment-idempotency models additively.
- Change pairing challenge semantics without breaking the v1 pairing flow.
- Add installation authentication and child membership checks inside each operation transaction.
- Add owner-scoped installation and child creation/list/revoke/rotation methods.
- Preserve existing per-child command/process-generation invariants and add cross-installation concurrency tests.

**C. Backend HTTP layer:**
- Add v2 enrollment and child-scoped Agent routes.
- Add bounded child discovery/reconciliation.
- Add owner-session installation/child management routes.
- Add strict schemas, rate-limit scopes, non-disclosing cross-installation errors and route-level tests.

**D. Go Agent:**
- Add durable enrollment state machine and retry-safe v2 enrollment.
- Add installation credential/key storage and rotation/revoke handling.
- Add child registry, reconciliation and per-child supervisor/state.
- Add explicit child-scoped heartbeat/poll/ACK/result client calls.
- Add constrained multi-unit installer, systemd and sudoers support.

**E. Verification and rollout:**
- Add shared crypto golden vectors and negative tests.
- Add PostgreSQL 19 tests for idempotency, membership, constraints, lock ordering, revocation and concurrent child operations.
- Add Go tests for fsync/atomic persistence, lost-response retry, multiple children, child isolation and per-child restart fencing.
- Run full CI on the exact combined Backend/Agent commit; then test against a disposable PostgreSQL 19 database and a disposable Linux VPS before considering any live rollout.
- Reconcile actual database migration history and rehearse the additive backfill before assigning migration versions. No production migration or deployment is implied.

**Audit conclusion:** v2 is not a route-only change. It is a coordinated identity, persistence, transaction, HTTP, local-state, process-supervision and installer change. The present v1 source is internally consistent around one credential per child; it must be preserved as a separate compatibility path while v2 is introduced. No runtime code or SQL was changed by this audit.


## 13. Linux installer, systemd and sudoers compatibility audit — 2026-12-26

Audited the following exact files on `integration/backend-full-with-steam-openid`:

- `agent/linux/scripts/install.sh`
- `agent/linux/scripts/account-guard.sh`
- `agent/linux/scripts/directory-guard.sh`
- `agent/linux/systemd/psz-community-agent.service`
- `agent/linux/sudoers/psz-community-agent`
- `agent/linux/scripts/test-install-rollback.sh`
- `agent/linux/scripts/test-install-late-rollback.sh`
- `agent/linux/scripts/test-sudoers-policy.sh`
- `agent/linux/internal/agent/agent.go`
- `agent/linux/AGENTS.md`

### 13.1 Confirmed single-server assumptions

1. Installer declares one fixed `SERVER_UNIT=psz-dedicated-server.service` and refuses installation unless `systemctl cat` can resolve that unit.
2. Agent systemd unit is one fixed `psz-community-agent.service`, with one config path and one state directory.
3. Sudoers grants exactly five fixed commands (start, stop, restart, ActiveState and InvocationID inspection) for only `psz-dedicated-server.service`.
4. Go `Config` and `Systemd` controller contain one `SystemdUnit`; command validation compares each command against one `CommunityServerID`.
5. Go durable state contains one heartbeat sequence, invocation ID, process generation, pending command and completion journal.
6. Installer rollback tracks one Agent service and its installation artifacts. Existing tests validate cleanup/preservation for that single installation.

These safeguards are useful and must not be weakened. They do not yet constitute a multi-server installation model.

### 13.2 Required v2 host model

- Keep one privileged boundary and one unprivileged Agent service per Installation.
- Introduce a root-owned local instance registry, provisioned only through a trusted installer/owner-controlled operation. Each entry binds a Backend child ID to a locally generated, validated systemd unit name and fixed service paths.
- Agent runtime reads this registry but cannot modify it. Backend commands may select a registered child ID only; they cannot supply a unit name, executable path, environment, shell fragment or filesystem path.
- Use a single narrow privileged helper or generated sudoers command allowlist. Prefer an exact per-instance allowlist generated from validated registry entries over broad systemctl wildcards. The Agent must not be able to add entries or widen its own privileges.
- Unit names must be generated/validated against a strict grammar and reserved namespace, checked for collisions, and bound to the expected service definition. Do not trust arbitrary pre-existing units merely because their names match a regex.
- Keep each child process's heartbeat sequence, invocation ID, generation, pending command and completion journal isolated in the Agent's durable state. Atomic updates must prevent concurrent child loops from overwriting each other's state.
- Installation revoke must stop accepting commands for all children and fence in-flight operations. It must not silently delete child server data or unrelated systemd units.
- Child removal must have an explicit lifecycle: stop/fence, revoke child association, then optional service/unit/data cleanup under owner authorization. Removing one child must not stop or revoke siblings.

### 13.3 Installer changes required

1. Split installation of the Agent service from provisioning of a Dedicated Server instance. The Agent must be installable before any child unit exists.
2. Preserve strict root ownership, mode checks, symlink rejection, account policy, fixed executable paths and no-overwrite behavior.
3. Add a separate instance-provisioning operation that creates or validates one child unit and its service files; it must never overwrite an existing unrelated unit.
4. Generate/update the root-owned instance registry and sudoers policy atomically. Validate both before activating a new instance.
5. On failure, rollback only artifacts created by the current invocation. Preserve pre-existing child units, state, credentials and owner data.
6. On removal of an instance, verify that its unit and files are owned by this Agent installation before cleanup. Never infer ownership from a matching unit name alone.
7. Keep test-mode filesystem redirection and mock systemd support, but extend them to two or more children and verify cross-child isolation.
8. Define safe upgrade behavior for the existing single-server installation: migrate its current unit into one registry entry without changing the existing child ID, state, command journal or process-generation history.

### 13.4 systemd and sudoers changes required

- Agent service remains one hardened service under `psz-agent:psz-agent`, with `NoNewPrivileges`, filesystem protections, restrictive umask and only its own state directory writable.
- Dedicated Server units remain separate services. Do not run game server processes as the Agent service account merely to simplify orchestration.
- Any privileged helper must have fixed root-owned binary/script paths, strict input validation, no shell evaluation, no arbitrary environment or path input, and an exact operation allowlist.
- Sudoers must not grant `systemctl *`, arbitrary unit names, arbitrary verbs, `ALL`, shell access or general root commands.
- Validate generated sudoers with `visudo -cf` and every generated unit with `systemd-analyze verify` before activation.
- Registry and generated policy updates must be fail-closed: if either is missing, stale, malformed or inconsistent, the Agent must refuse the affected child operation rather than fall back to broad privileges.

### 13.5 Additional tests required

**Installer / host policy**
- Install Agent when zero Dedicated Server units exist.
- Provision two children and verify distinct unit IDs and state directories.
- Reject duplicate child IDs, duplicate unit names, path traversal, symlinks, unexpected ownership and pre-existing unrelated units.
- Fail at each provisioning stage and prove rollback removes only newly created artifacts.
- Remove child A and prove child B's unit, config, state and commands remain untouched.
- Upgrade the current one-server install into the registry without changing its identity or state.
- Reject a tampered registry or sudoers file and never broaden privileges automatically.

**Agent / process isolation**
- Heartbeat sequence and process generation for child A do not alter child B.
- Restart of child A does not fence or reset child B.
- A command addressed to child A cannot execute through child B's unit.
- Concurrent child state writes do not lose either child's pending command or completion journal.
- Installation revoke fences every child; child revoke affects only that child.
- Agent restart restores each child's independent state and recovers pending commands without duplicate execution.

**Privilege boundary**
- Unknown child ID and unregistered unit are rejected.
- Agent cannot add or edit registry entries.
- Agent cannot execute arbitrary systemctl commands or access another service's unit.
- Generated sudoers rejects wildcard verbs, wildcard unit names, extra principals and unrestricted commands.

### 13.6 Audit conclusion

The current installer and host controls are deliberately single-server and tightly constrained. Do not generalize them by replacing the fixed unit with a configurable string or a sudoers wildcard. V2 needs an installation-scoped, root-owned child registry plus exact privileged-operation mapping and per-child durable state.

This is a source-level compatibility audit only. No installer, systemd, sudoers, Go runtime or test files were changed. No host installation or VPS was accessed.


## 14. Canonical Backend v1 ↔ Go Agent wire-contract parity audit — 2026-12-26

Reviewed the exact canonical integration source:
- Backend HTTP handler: `src/community-agent-http-handler.ts` (blob `d3e48ce680df3b7d734a9b2715c9483bff6a0d2f`).
- Backend PostgreSQL store: `src/postgres-community-agent-store.ts` (blob `82e5aa6549db76e706c164c0338e0e73ee769a12`).
- Go Agent transport/runtime: `agent/linux/internal/agent/agent.go` (blob `07d185834740b4f688a3f08d4ac686dfd98b847e`).
- Go enrollment bootstrap: `agent/linux/internal/agent/bootstrap.go` (blob `87f29ba858098411eec81d3016b5c5f17c501c00`).
- Go CLI: `agent/linux/cmd/psz-agent/main.go` (blob `6bfcce03e3a9e556a764b8ddd148174af2ed57a5`).
- Go example config: `agent/linux/config.example.json` (blob `87cab90448990e83a2c5c8563a88337098f79269`).

This is a static source comparison. No Go tests, Backend tests, live API calls or VPS operations were run as part of this section.

### 14.1 Enrollment

Current v1 request:
```json
{ "protocolVersion": "1", "pairingCode": "pszp_<43 base64url characters>" }
```
- Manager creates the pairing challenge with `POST /v1/community-agent/pairing-challenges`, request `{ "serverLabel": string }`, authenticated by owner cookie session + Origin + CSRF.
- Backend returns HTTP 201 with `challengeId`, one-time `pairingCode`, and `expiresAt`.
- Agent redeems the code directly at `POST /v1/community-agent/enroll`.
- Backend accepts exactly the two enrollment keys above, creates a server ID, credential ID and random bearer credential, then transactionally consumes the challenge and creates the child server and credential.
- Backend returns HTTP 201:
```json
{
  "communityServerId": "UUID",
  "credentialId": "UUID",
  "agentCredential": "psza_<43 base64url characters>",
  "protocolVersion": 1
}
```
- Go bootstrap uses a strict JSON decoder with unknown-field rejection, validates both UUIDs, protocol version and token format, and writes the credential to a new mode-0600 config file without printing it.

Result: **request and response shapes are compatible on the canonical PR #154 integration branch**. This is the older server-scoped enrollment contract, not the installation-scoped idempotent v2 contract. The Go bootstrap currently does not generate/persist a client credential or enrollment idempotency key before sending; a lost HTTP 201 response cannot be recovered by retrying the same enrollment tuple.

### 14.2 Heartbeat

Go sends `POST /v1/community-agent/heartbeat` with bearer Agent credential and:
```json
{
  "protocolVersion": 1,
  "agentVersion": "0.1.0",
  "processGeneration": "UUID",
  "sequence": 1,
  "serverProcessState": "running"
}
```
Backend requires those five fields and permits only these optional top-level fields: `serverBuild`, `currentMap`, `currentMode`, `playerCount`, `telemetry`. The telemetry object permits only `cpuPercent`, `memoryBytes`, and `diskFreeBytes`.

Backend success response is:
```json
{
  "accepted": true,
  "serverTime": "ISO-8601 timestamp",
  "nextHeartbeatSeconds": 15,
  "commandPollAfterSeconds": 0
}
```
Go currently decodes no heartbeat response body. That is compatible because it only relies on the HTTP success status; it does not consume the server timing hints.

Result: **request shape is compatible**. The current Go Agent sends no optional build/map/player/telemetry fields, so those values remain unavailable unless another Agent implementation sends them. Do not represent them as measured by this Go Agent today.

### 14.3 Command poll

Go sends:
```json
{ "protocolVersion": 1, "processGeneration": "UUID" }
```
Backend also permits optional `lastAcknowledgedSequence`; Go omits it. Backend returns `{ "commands": [] }` or an array containing at most one command with:
- `commandId`
- `communityServerId`
- `operation`
- `issuedAt`
- `expiresAt`
- `idempotencyKey`
- `parameters`
- `protocolVersion`

Go's command struct consumes `commandId`, `communityServerId`, `operation`, `expiresAt`, `parameters`, and `protocolVersion`. It ignores the additional `issuedAt` and `idempotencyKey` fields because Go's normal JSON unmarshal does not reject unknown response fields. Neither field is currently used by the Agent runtime.

Result: **structurally compatible with two intentionally unused response fields**. If a later Agent implementation relies on `idempotencyKey` or issue-time semantics, add explicit fields and validation rather than assuming they are currently enforced client-side.

### 14.4 Command acknowledgement

Go sends to `POST /v1/community-agent/commands/{commandId}/ack`:
```json
{ "processGeneration": "UUID", "state": "accepted" }
```
or:
```json
{ "processGeneration": "UUID", "state": "rejected", "reasonCode": "stable_code" }
```
Backend requires `processGeneration` and `state`, permits optional `reasonCode`, and accepts only `accepted` or `rejected`. Backend responds with `{ "status": "accepted" }` or `{ "status": "duplicate" }`; Go does not decode this response body.

Result: **request shape is compatible**. Backend 404/409 responses are surfaced to Go as HTTP status only; the Go transport does not decode the Backend `{ "error": "..." }` body.

### 14.5 Command result

Go sends to `POST /v1/community-agent/commands/{commandId}/result`:
```json
{ "processGeneration": "UUID", "state": "running" }
```
or terminal `succeeded` / `failed`, with optional `resultCode` and `safeMessage`.

Backend requires `processGeneration` and `state`, permits only `resultCode` and `safeMessage` as optional fields, and rejects client-supplied timestamps or any other unknown key. The current Go Agent sends no timestamps.

Result: **request shape is compatible**. PostgreSQL owns transition timestamps. Backend response bodies are not decoded by Go.

### 14.6 Error handling and response validation

- Backend JSON errors use `{ "error": "STABLE_CODE" }`.
- Go `HTTPStatusError` retains the HTTP status but discards the response body, so it cannot branch on the Backend error code.
- Go treats any HTTP 404 or 409 from command ACK/result as a terminal command error and discards local pending state after fencing/cleanup. It does not distinguish `COMMAND_NOT_FOUND`, `COMMAND_STATE_CONFLICT`, `STALE_PROCESS_GENERATION`, or other 409 codes.
- Enrollment bootstrap does inspect HTTP 401 as invalid/expired/used pairing code, but other failures are reported by status code only.
- The normal Go client does not strictly validate the JSON command response envelope; it uses ordinary `json.Unmarshal`, which ignores unknown fields. It validates the command ID and later checks the command's child ID, protocol version, operation and empty parameters before execution.

These behaviors are not a demonstrated wire incompatibility on the current v1 routes, but they are limitations in machine-readable error handling and response validation. Before expanding v2 operations, define a stable versioned error envelope and explicit retryability/fencing semantics. Do not globally treat every future 409 as equivalent without specifying which conflicts require dropping pending local work.

### 14.7 v1 parity conclusion

| Flow | Backend ↔ Go request/response | Assessment |
|---|---|---|
| Pairing challenge (Manager → Backend) | Manager sends `serverLabel`; Backend returns challenge ID/code/expiry | Compatible at source level |
| Enrollment (Agent → Backend) | String version + pairing code; Backend returns server ID, credential ID, bearer token, numeric version | Compatible at source level; not retry-safe after response loss |
| Heartbeat | Required fields and optional fields align | Compatible |
| Poll | Request aligns; response contains two extra fields ignored by Go | Compatible; ignored fields documented |
| ACK | Request fields and states align | Compatible |
| Result | Request fields align; timestamps are not sent | Compatible |
| Errors | Backend error code body is ignored by Go | Partial semantic limitation, not a payload-shape blocker |

The canonical v1 path is internally aligned for its current one-credential-per-child topology. This does **not** validate the older divergent Agent transport branch or prove live deployment compatibility.

### 14.8 v2 implementation constraints derived from this comparison

1. Use separate v2 routes and protocol version; never reinterpret v1 payloads.
2. Enrollment v2 must use the Installation identity and durable client-generated credential/idempotency tuple specified in the v2 contract. Agent must persist retry material before the first request.
3. Agent authentication must resolve Installation identity, not one child server identity.
4. Every child heartbeat, poll, ACK and result must include an explicit child `communityServerId`; Backend must verify installation membership in the same transaction as the child mutation.
5. Define whether poll returns one command or a bounded batch; include a documented cursor/sequence model if batches are introduced.
6. Define the exact response schema for commands, including whether `issuedAt` and `idempotencyKey` are required and consumed by the Agent.
7. Define a versioned error envelope and a table mapping each HTTP status + error code to retry, reconcile, fence, or terminal behavior.
8. Keep owner Manager calls session-authenticated with Origin + CSRF. Keep Agent calls bearer-authenticated. Never route Agent credentials through the Manager browser.
9. Add shared JSON golden fixtures consumed by Backend TypeScript tests and Go tests; include unknown fields, malformed UUIDs, numeric bounds, lost enrollment response, replay, duplicate requests, cross-installation child IDs, stale generation, revoked credentials and all documented error mappings.

No runtime code, SQL, migration, Manager UI, Agent installer or deployment was changed by this audit.


## 15. Installation v2 JSON contract proposal — 2026-12-26

**Status: proposed contract for review; not implemented and not yet frozen.** The schemas below define the intended separation of owner, Installation and child-server authority. They are additive v2 routes. Existing v1 request/response bodies and semantics remain unchanged.

### 15.1 Common wire rules

- Base path: `/v2/community-agent` for Agent-to-Backend routes and `/v2/owner` for owner-session routes. These are proposed route prefixes, not currently registered routes.
- JSON encoding: UTF-8, `Content-Type: application/json`; reject duplicate JSON object keys, unknown keys on request objects, invalid UTF-8, non-finite numbers and values outside declared bounds.
- `protocolVersion` is the JSON integer `2`; reject strings, floats and coercion.
- IDs are opaque UUID strings. Clients must not infer ordering or embed meaning in them.
- Timestamps are RFC 3339 UTC strings with explicit `Z`; server-generated timestamps are authoritative.
- All paginated lists use an opaque `nextCursor` string or `null`, with a server-enforced bounded page size. Clients must not construct cursors.
- No endpoint returns a bearer credential, private key, proof secret or credential digest after enrollment.
- Cross-owner and cross-Installation resource lookups must not disclose whether an unrelated ID exists. Return the same non-disclosing authorization/not-found result.
- Request body limits, string lengths, integer ranges and maximum page sizes must be enforced by both route schemas and persistence boundaries.

### 15.2 Proposed enrollment sequence

1. Owner creates an Installation through the owner-session API.
2. Owner creates an enrollment challenge scoped to that Installation.
3. Agent generates a random bearer credential and Ed25519 key pair locally; it durably persists the credential, private key, challenge ID, idempotency key and request digest before sending the enrollment request.
4. Agent signs the canonical enrollment tuple with the Ed25519 private key.
5. Backend validates the owner-created challenge, proof, Installation status and idempotency tuple in one transaction; stores only the bearer credential digest and public key.
6. Agent receives resource IDs and status, but no secret is returned by Backend.
7. If the response is lost, Agent repeats the exact request with the same idempotency key and identical body. Backend returns the same durable result. Reuse of the key with a different body digest returns a conflict.

The exact Ed25519 canonicalization algorithm and test vectors are a contract-freeze gate. Recommended deterministic representation: RFC 8785 JSON Canonicalization Scheme over a versioned, fixed-field proof object. Do not sign an implementation-dependent map serialization.

### 15.3 Owner-session routes (Manager → Backend)

All state-changing routes require the existing HttpOnly owner session, validated Origin and CSRF token. Owner ID is derived from the authenticated session and must never be accepted as authority from the request body.

**Create Installation**

`POST /v2/owner/installations`

Request:
```json
{
  "protocolVersion": 2,
  "displayName": "Production host"
}
```

Response `201 Created`:
```json
{
  "installation": {
    "installationId": "UUID",
    "displayName": "Production host",
    "status": "pending_enrollment",
    "createdAt": "2026-12-26T10:00:00Z"
  }
}
```

**List Installations**

`GET /v2/owner/installations?limit=50&cursor=<opaque>`

Response `200 OK`:
```json
{
  "installations": [
    {
      "installationId": "UUID",
      "displayName": "Production host",
      "status": "active",
      "agentStatus": "online",
      "lastSeenAt": "2026-12-26T10:00:00Z",
      "childCount": 2
    }
  ],
  "nextCursor": null
}
```

**Create enrollment challenge**

`POST /v2/owner/installations/{installationId}/enrollment-challenges`

Request:
```json
{ "protocolVersion": 2 }
```

Response `201 Created`:
```json
{
  "challengeId": "UUID",
  "pairingCode": "pszv_<one-time-high-entropy-code>",
  "expiresAt": "2026-12-26T10:10:00Z"
}
```

The pairing code is shown once to the owner and must not be placed in URLs, analytics, persistent browser storage or logs. The challenge is bound to the selected Installation, owner and expiry. It does not create a child Community Server.

**Create child Community Server**

`POST /v2/owner/installations/{installationId}/community-servers`

Request:
```json
{
  "protocolVersion": 2,
  "displayName": "Containment EU #1"
}
```

Response `201 Created`:
```json
{
  "communityServer": {
    "communityServerId": "UUID",
    "installationId": "UUID",
    "displayName": "Containment EU #1",
    "provisioningState": "requested",
    "createdAt": "2026-12-26T10:00:00Z"
  }
}
```

Child creation is a separate owner-authorized operation. It must not accept a systemd unit, executable path, filesystem path, shell command, sudoers fragment or arbitrary host configuration.

**List children**

`GET /v2/owner/installations/{installationId}/community-servers?limit=50&cursor=<opaque>`

Response `200 OK`:
```json
{
  "communityServers": [
    {
      "communityServerId": "UUID",
      "installationId": "UUID",
      "displayName": "Containment EU #1",
      "provisioningState": "ready",
      "processState": "running",
      "lastHeartbeatAt": "2026-12-26T10:00:00Z"
    }
  ],
  "nextCursor": null
}
```

**Installation revoke**

`POST /v2/owner/installations/{installationId}/revoke`

Request:
```json
{ "protocolVersion": 2, "reason": "owner_requested" }
```

Response `200 OK`:
```json
{
  "installationId": "UUID",
  "status": "revoked",
  "revokedAt": "2026-12-26T10:00:00Z"
}
```

Revoke must transactionally fence new Agent operations and in-flight child mutations. It must not silently delete child rows, game data or unrelated host units. Whether revocation also requests a best-effort Agent shutdown is a separate lifecycle policy and must be explicitly specified.

### 15.4 Agent enrollment

`POST /v2/community-agent/enroll`

Request:
```json
{
  "protocolVersion": 2,
  "challengeId": "UUID",
  "pairingCode": "pszv_<one-time-high-entropy-code>",
  "idempotencyKey": "UUID",
  "credentialId": "UUID",
  "credentialSecret": "pszi_<client-generated-high-entropy-secret>",
  "publicKey": "<base64url-encoded-Ed25519-public-key>",
  "proof": "<base64url-encoded-Ed25519-signature>"
}
```

The Agent generates `credentialId`, `credentialSecret`, Ed25519 key pair and `idempotencyKey` locally. The private key is never transmitted. The proof signs a canonical object containing at least: protocol version, challenge ID, idempotency key, credential ID, SHA-256 digest of the exact credential secret bytes, and public key. The challenge code is also bound to the challenge validation; the proof object must include a digest of the exact submitted pairing-code bytes so the signed request cannot be substituted.

Backend stores only a one-way digest of the bearer secret and the public key. It must not persist plaintext credential or private key. The exact secret prefix, entropy and base64url encoding are fixed in the crypto appendix before implementation.

Response `201 Created`:
```json
{
  "installationId": "UUID",
  "credentialId": "UUID",
  "status": "active",
  "protocolVersion": 2,
  "enrolledAt": "2026-12-26T10:00:00Z"
}
```

A replay with the same idempotency key and same canonical request digest returns the same logical success response (HTTP `200 OK` for replay is proposed). Same key with a different digest returns `409 IDEMPOTENCY_KEY_REUSED`. Expired/consumed challenge with a new key returns a stable conflict code. Backend must not reveal whether a pairing code belongs to another owner's Installation.

### 15.5 Installation authentication and child discovery

For the initial v2 proposal, Agent runtime calls use the client-generated bearer secret in `Authorization: Bearer ...`; Backend resolves it to one Installation credential. The Ed25519 key is mandatory for enrollment proof. Whether each runtime request must additionally carry an Ed25519 request signature is **not frozen** and must be decided in the threat-model review before implementation. Bearer-only runtime authentication means theft of the local bearer secret remains sufficient to impersonate the Agent.

**Discover children**

`GET /v2/community-agent/installations/{installationId}/community-servers?limit=100&cursor=<opaque>`

Response `200 OK`:
```json
{
  "installationId": "UUID",
  "communityServers": [
    {
      "communityServerId": "UUID",
      "displayName": "Containment EU #1",
      "desiredState": "running",
      "revision": 12
    }
  ],
  "nextCursor": null
}
```

The authenticated credential's Installation ID must equal the path ID. Backend returns only children currently assigned to that Installation. Reconciliation is revision-based; a child reassignment or revoke must invalidate stale local ownership. The response must not include host unit names or privileged paths.

### 15.6 Child-scoped runtime messages

All child-scoped requests include explicit `communityServerId`. Backend checks credential → Installation → child membership in the same transaction that records the message or changes command state.

**Heartbeat**

`POST /v2/community-agent/heartbeat`

Request:
```json
{
  "protocolVersion": 2,
  "communityServerId": "UUID",
  "agentVersion": "2.0.0",
  "processGeneration": "UUID",
  "sequence": 1,
  "serverProcessState": "running",
  "telemetry": {
    "cpuPercent": 12.5,
    "memoryBytes": 1073741824,
    "diskFreeBytes": 53687091200
  }
}
```

Response `200 OK`:
```json
{
  "accepted": true,
  "communityServerId": "UUID",
  "serverTime": "2026-12-26T10:00:00Z",
  "nextHeartbeatSeconds": 15,
  "commandPollAfterSeconds": 0,
  "childRevision": 12
}
```

Sequence is monotonic per child and process generation, not global to the Installation. Numeric bounds and stale-generation behavior must be enforced transactionally.

**Poll**

`POST /v2/community-agent/commands/poll`

Request:
```json
{
  "protocolVersion": 2,
  "communityServerId": "UUID",
  "processGeneration": "UUID",
  "afterSequence": 0,
  "limit": 1
}
```

Response `200 OK`:
```json
{
  "communityServerId": "UUID",
  "commands": [
    {
      "commandId": "UUID",
      "sequence": 1,
      "operation": "restart",
      "issuedAt": "2026-12-26T10:00:00Z",
      "expiresAt": "2026-12-26T10:01:00Z",
      "idempotencyKey": "UUID",
      "parameters": {},
      "processGeneration": "UUID",
      "protocolVersion": 2
    }
  ],
  "nextSequence": 1
}
```

The initial proposal deliberately limits `limit` to 1 to preserve the existing single-command execution and durable pending-command semantics. Raising it requires a separate bounded-queue design, ordering guarantees and per-command persistence tests.

**ACK**

`POST /v2/community-agent/commands/{commandId}/ack`

Request:
```json
{
  "protocolVersion": 2,
  "communityServerId": "UUID",
  "processGeneration": "UUID",
  "state": "accepted"
}
```

Rejected ACK:
```json
{
  "protocolVersion": 2,
  "communityServerId": "UUID",
  "processGeneration": "UUID",
  "state": "rejected",
  "reasonCode": "unsupported_operation"
}
```

Response:
```json
{ "status": "accepted" }
```
or `{ "status": "duplicate" }` for an idempotent duplicate of the same transition.

**Result**

`POST /v2/community-agent/commands/{commandId}/result`

Request:
```json
{
  "protocolVersion": 2,
  "communityServerId": "UUID",
  "processGeneration": "UUID",
  "state": "succeeded",
  "resultCode": "process_restarted",
  "safeMessage": "Dedicated Server restarted"
}
```

Allowed states: `running`, `succeeded`, `failed`. Server owns transition timestamps. Agent-supplied timestamps are rejected. Result/ACK idempotency is scoped to command ID, child ID, process generation and exact transition payload.

### 15.7 Error envelope and retry semantics

Proposed common error body:
```json
{
  "error": {
    "code": "STALE_PROCESS_GENERATION",
    "message": "The command belongs to an obsolete process generation.",
    "requestId": "UUID",
    "retryable": false
  }
}
```

The `message` is safe for logs/UI and must not include secrets, SQL, stack traces or cross-owner resource existence. Clients branch on `code`, not message text.

| HTTP | Stable code examples | Agent/Manager behavior |
|---|---|---|
| 400 | `INVALID_REQUEST`, `UNSUPPORTED_PROTOCOL_VERSION` | Do not retry unchanged request; surface validation error. |
| 401 | `INVALID_CREDENTIAL`, `CREDENTIAL_REVOKED` | Stop Agent API calls; require owner-authorized re-enrollment/rotation flow. |
| 403 | `ORIGIN_NOT_ALLOWED`, `CSRF_INVALID` | Do not retry automatically; owner must re-establish valid session/origin. |
| 404 | `RESOURCE_NOT_AVAILABLE` | Non-disclosing; reconcile only when route contract says resource may have been removed. |
| 409 | `IDEMPOTENCY_KEY_REUSED`, `STALE_PROCESS_GENERATION`, `COMMAND_STATE_CONFLICT`, `INSTALLATION_REVOKED` | Code-specific behavior; never treat every 409 as equivalent. |
| 410 | `ENROLLMENT_CHALLENGE_EXPIRED` | Start a new owner-authorized challenge; do not reuse old code. |
| 422 | `INVALID_PROOF`, `CHILD_NOT_ASSIGNED` | Terminal for this request; do not retry unchanged. |
| 429 | `RATE_LIMITED` | Respect `Retry-After`; bounded exponential backoff with jitter. |
| 5xx | `INTERNAL_ERROR`, `TEMPORARILY_UNAVAILABLE` | Retry only idempotent operations with the same idempotency key and exact body. |

A 404/409 must not cause Agent to discard durable pending command state unless the specific error code and state-transition contract explicitly require that action. Unknown error codes fail closed and preserve recoverable local state.

### 15.8 Contract freeze gates and unresolved decisions

The following items must be resolved before coding begins; the JSON above is a proposal, not a claim that these decisions are already approved:

1. **Runtime proof-of-possession:** whether Ed25519 signs every Agent request or only enrollment. Bearer-only runtime authentication is simpler but has a larger credential-theft impact.
2. **Credential encoding:** exact secret byte length, prefix, base64url canonical form, hashing algorithm and rotation overlap window.
3. **Proof canonicalization:** exact RFC 8785 fields, domain-separation prefix, signature encoding and cross-language golden vectors.
4. **Challenge policy:** entropy, TTL, one-time consumption, rate limits, maximum active challenges per Installation and recovery after a lost enrollment response.
5. **Idempotency retention:** durable retention period and behavior after record expiry; do not silently permit an old key to create a second credential.
6. **Child lifecycle:** whether owner child creation yields `requested` until Agent acknowledges local provisioning; exact desired/observed state transitions and deletion/revoke ordering.
7. **Heartbeat telemetry:** which fields are required, optional, unavailable, bounded and privacy-sensitive; no fabricated metrics.
8. **Command semantics:** exact operation allowlist, parameter schemas, sequence allocation, expiry and cancellation behavior.
9. **Pagination/reconciliation:** cursor lifetime, stable ordering, revision semantics and handling of child removal while a page is being traversed.
10. **Credential rotation/revocation:** overlap policy, atomic fence point, in-flight command treatment and local Agent recovery procedure.
11. **Error-code registry:** final exhaustive code list and exact mapping to retry, reconcile, preserve state, fence or terminal handling.
12. **v1 coexistence and retirement:** supported versions, minimum Agent versions, rollback window and explicit v1 deprecation criteria.

### 15.9 Required cross-language golden fixtures

Before implementation is considered complete, add shared fixture files consumed by Backend TypeScript and Go tests for:
- valid enrollment request, proof bytes, request digest and response;
- same idempotency key + same digest replay;
- same key + changed digest rejection;
- malformed/non-canonical UUID and base64url values;
- wrong protocol type (`"2"`, `2.0`, `null`);
- duplicate and unknown JSON keys;
- invalid Ed25519 signature, wrong public-key length and wrong proof domain;
- expired, consumed and wrong-Installation challenge;
- bearer credential digest match/mismatch and revoked credential;
- child ID belonging to another Installation;
- stale process generation and out-of-order heartbeat sequence;
- duplicate ACK/result and conflicting terminal transition;
- each registered error code and its required client action;
- lost enrollment response followed by exact idempotent retry.

Tests must assert exact serialized bytes where cryptographic signatures or digests depend on canonicalization. Do not duplicate hand-written expected JSON independently in TypeScript and Go; the fixture is the shared source.

No runtime code, SQL, migrations, Manager UI, Agent installer, CI configuration, deployment or production resource was changed by this proposal.


## 16. Installation v2 cryptographic profile proposal — 2026-12-26

**Status: reviewed proposal; cryptographic profile is not frozen and no implementation is implied.** This section narrows the choices from §15 using the existing v1 implementation and published algorithm specifications. It does not change v1 credentials or routes.

### 16.1 Existing v1 baseline observed in source

On the canonical integration branch:
- Backend creates pairing codes and Agent bearer tokens from 32 random bytes, encoded as unpadded Base64URL after the `pszp_` / `psza_` prefix.
- Backend stores SHA-256 digests rather than plaintext pairing codes or bearer tokens.
- The Go enrollment command receives a v1 pairing code, posts it to the Backend, then writes the returned Agent credential into a protected config file. It does not persist a client-generated idempotency tuple before the HTTP request.
- Go config installation uses a temporary file, mode `0600`, file sync, create-if-absent hard link and directory sync. This is a useful foundation, but the v2 identity must be durable before the first network request.

This baseline is a source-code observation, not a statement about deployed secrets or production storage.

### 16.2 Proposed algorithm suite

| Purpose | Proposed choice | Encoding |
|---|---|---|
| Enrollment proof | Ed25519, PureEdDSA | 32-byte public key; 64-byte signature |
| Agent bearer credential | CSPRNG-generated 256-bit random secret | 32 bytes, unpadded Base64URL, prefixed `pszi_` |
| Pairing code | CSPRNG-generated 256-bit random secret | Preserve one-time-code pattern; v2 prefix `pszv_` |
| Secret lookup digest | SHA-256 over the exact ASCII credential token including prefix | 32-byte digest stored as PostgreSQL `bytea` |
| Request/proof digest | SHA-256 over UTF-8 RFC 8785 JCS canonical JSON bytes | 32-byte digest |
| Public-key and signature transport | Unpadded Base64URL | Strict canonical decoder; reject padding and alternate encodings |

Do not use a password KDF for a uniformly random 256-bit bearer token. The token is not a human password; the security property comes from high entropy and a one-way digest lookup. Do not use HKDF to derive the bearer token from the Ed25519 key or vice versa. They are independent random credentials with different purposes.

Ed25519 is specified in RFC 8032; RFC 8785 defines deterministic JSON canonicalization for repeatable cryptographic operations. Both RFCs are informational publications, not Internet Standards Track specifications. Implementations must use vetted platform cryptographic libraries rather than custom curve or hash code.

### 16.3 Exact enrollment proof object

The Agent generates the following independently using the operating system CSPRNG:
- `credentialId`: UUID.
- `idempotencyKey`: UUID.
- `credentialSecret`: 32 random bytes, encoded as `pszi_<43 base64url chars>`.
- Ed25519 private seed: 32 random bytes; public key: 32 bytes derived by the Ed25519 library.

The Agent must durably persist the complete retry tuple, private seed, public key, exact pairing code, and canonical request body before sending the first HTTP request. The pairing code and bearer secret must never be written to logs, shell history, telemetry or error messages. Avoid command-line arguments for long-lived secrets; use a protected input channel.

The signed proof payload is the following exact object (no additional fields):
```json
{
  "protocolVersion": 2,
  "challengeId": "UUID",
  "idempotencyKey": "UUID",
  "credentialId": "UUID",
  "pairingCodeDigest": "<lowercase hex SHA-256 of exact ASCII pairingCode>",
  "credentialSecretDigest": "<lowercase hex SHA-256 of exact ASCII credentialSecret>",
  "publicKey": "<canonical unpadded base64url of 32 raw public-key bytes>"
}
```

Signature input bytes are:
1. UTF-8 bytes of the exact domain-separation prefix `Plague-Strike-Zombie/CommunityAgent/Enrollment/v2\0`.
2. Followed by UTF-8 bytes of the RFC 8785 JCS serialization of the proof payload above.

The Agent signs those bytes with PureEd25519 (not Ed25519ph and not an application-defined prehash mode). Backend verifies the 64-byte signature against the submitted 32-byte public key. The signature is transported as canonical unpadded Base64URL.

The enrollment request's idempotency digest is SHA-256 over RFC 8785 JCS serialization of the complete request object, including the proof. The proof payload itself excludes the signature to avoid recursive signing. JCS input is restricted to the exact fields above, valid Unicode strings, UUID strings and the integer protocol version; do not put floating-point values in signed objects.

### 16.4 Enrollment transaction and retry contract

Backend must execute these steps in one PostgreSQL transaction with a documented lock order:

1. Validate request size, strict JSON shape, canonical encodings, field formats and protocol version before acquiring database locks.
2. Resolve the challenge by challenge ID and pairing-code digest, including consumed challenges for idempotent replay lookup. Do not reveal the owning Installation.
3. Compute the canonical full-request digest.
4. Look up the idempotency key. If a record exists and its request digest matches, return the recorded Installation ID, credential ID and enrollment result without creating another credential. This replay path must work after the original challenge has been consumed or expired, provided the Installation remains active and the idempotency record is retained.
5. If the key exists with a different digest, return `409 IDEMPOTENCY_KEY_REUSED`. Do not mutate the challenge or credential state.
6. For a new key, require a valid, unexpired, unconsumed, unrevoked challenge; verify the Ed25519 proof; require the Installation to be eligible for enrollment.
7. Insert the Installation credential row containing credential ID, Installation ID, bearer-secret digest, Ed25519 public key, creation time and revocation state. Never store plaintext bearer secret or private seed.
8. Insert the idempotency record containing key, canonical request digest, challenge ID, Installation ID, credential ID, result status and creation time. Do not store pairing code, bearer secret, private seed or signature as a reusable secret.
9. Consume the challenge and append the audit event.
10. Commit, then return the response. Any failure before commit rolls back credential creation, idempotency record and challenge consumption together.

The idempotency key must have a database-enforced uniqueness constraint. The transaction must handle two concurrent identical requests so that exactly one creates the credential and the other receives the stored result. Concurrent requests using the same key but different bodies must produce one winner and one conflict, never two credentials.

**Retention rule:** keep the idempotency result for at least the full supported Agent recovery window. During the initial v2 rollout, do not delete idempotency rows while the Installation remains active; retain a non-secret tombstone after revocation for the same audit-retention period as the Installation. A shorter retention period requires an explicit retry-window decision and tests proving that expiry cannot create a second credential from a consumed challenge.

### 16.5 Agent durable persistence state machine

Proposed local states:
- `prepared`: secret, key pair, challenge, idempotency key, request digest and exact retry body have been written and fsynced; no network request sent yet.
- `request_in_flight`: request may have reached Backend; durable state remains sufficient to replay the exact request.
- `enrolled`: response IDs verified and committed to local state; challenge code and enrollment retry body can be securely erased after the enrolled state is durably committed.
- `recovery_required`: local state is incomplete, tampered, or inconsistent; do not silently generate a new credential or a new idempotency key.

Persistence requirements:
- Use a root-owned directory and restrictive permissions appropriate to the final installer threat model; reject symlinks and unexpected ownership.
- Write a temporary file with mode `0600`, fsync the file, atomically install without overwriting an existing identity, then fsync the containing directory.
- Keep the private seed and bearer secret out of diagnostic output and support bundles.
- Do not erase the retry tuple on network timeout, connection reset, HTTP 5xx or malformed response. Retry the exact canonical request with the same key and same body.
- After a confirmed idempotent success, atomically persist Installation ID and credential ID before removing the one-time pairing code and request material.
- If the response is lost after Backend commit, the next retry returns the same logical enrollment result; it must not create a second credential.

A local rollback must never replace an existing Installation identity or reset child process generations and command journals.

### 16.6 Runtime proof-of-possession decision

The current §15 proposal uses the bearer credential for runtime Agent authentication and Ed25519 proof for enrollment. This is **not equivalent** to per-request proof-of-possession: theft of the bearer secret alone would still allow runtime impersonation.

Two valid design directions remain:

- **Bearer-only runtime:** simpler transport and fewer replay-state requirements. Requires strict host permissions, secret isolation, rotation/revocation, TLS and monitoring. Treat bearer theft as full Installation credential compromise.
- **Signed runtime requests:** each request includes a signature over method, canonical path/query, timestamp, unique request nonce, body digest, Installation/child identity and process generation. Backend needs bounded clock skew and durable replay prevention, plus shared signing fixtures and concurrency tests. This increases implementation and database complexity but prevents a stolen bearer token alone from authorizing requests when the private key remains protected.

Do not claim the second option is implemented by merely storing an Ed25519 public key. Do not add custom nonce or timestamp logic until its replay window, persistence, concurrent request ordering and clock-skew behavior are fully specified.

**Recommendation for the next threat-model review:** keep the two options open until the Agent host threat model decides whether bearer and private key have meaningfully separate protection boundaries. If both are readable by the same compromised process/account, per-request signatures add little protection against that compromise.

### 16.7 Rotation and revocation requirements

- Credential rotation creates a new credential ID, bearer secret and Ed25519 key pair. The new credential must be durably installed and confirmed before the old credential is revoked.
- A short, explicitly bounded overlap may allow both credentials during rotation; Backend must identify which credential authenticated each request and audit the transition.
- Revocation is an atomic Backend fence: after its commit, new requests using the revoked credential must fail. In-flight child mutations must either commit before the fence or fail after it according to a single documented lock order.
- Lost rotation responses must use their own idempotency key and stored result, following the same replay discipline as enrollment.
- Do not rotate or revoke by overwriting a credential row in a way that makes audit history ambiguous. Preserve credential IDs and lifecycle timestamps.
- Installation revoke fences all credentials and all child operations. Child removal does not revoke the Installation credential or sibling children.

### 16.8 Cross-language cryptographic verification matrix

Backend TypeScript and Go must consume the same fixture files and verify identical bytes:
- RFC 8032 Ed25519 known-answer vectors (valid and invalid signatures).
- 32-byte public key, 32-byte private seed and 64-byte signature lengths.
- RFC 8785 canonical JSON examples, including property order, escaped strings and Unicode.
- Domain-separation prefix mismatch.
- One-byte mutation in every signed field.
- Wrong pairing-code digest, credential-secret digest, public key, challenge ID, idempotency key and protocol version.
- Non-canonical Base64URL (padding, invalid alphabet, wrong length and alternate encodings).
- Same idempotency key + same canonical request digest under concurrent requests.
- Same key + changed request digest.
- Backend commit followed by simulated lost HTTP response and exact retry.
- Agent crash at every persistence/network boundary, followed by recovery without generating a second identity.
- Credential rotation, overlap expiry, old-key rejection and Installation revoke fencing.

The RFC 8032 test vectors validate the Ed25519 primitive; they do not replace the project-specific proof, canonicalization, persistence and transaction tests.

### 16.9 Sources and scope

- RFC 8032, *Edwards-Curve Digital Signature Algorithm (EdDSA)*: https://www.rfc-editor.org/rfc/rfc8032.html
- RFC 8785, *JSON Canonicalization Scheme (JCS)*: https://www.rfc-editor.org/rfc/rfc8785.html
- RFC 5869, *HMAC-based Extract-and-Expand Key Derivation Function (HKDF)*: https://www.rfc-editor.org/rfc/rfc5869.html

HKDF is documented here as a standard-purpose KDF, but the proposed enrollment design does not need it because it generates independent random credentials and signing keys rather than deriving one from another.

No runtime code, SQL, migrations, shared fixture files, Agent installer, Manager UI, CI configuration, deployment or production resource was changed by this cryptographic proposal.


## 17. Linux Agent host threat-model assessment — 2026-12-26

**Status: source-backed assessment and design recommendation; no runtime change.** This section evaluates the v2 cryptographic alternatives against the actual Linux Agent deployment boundary on the canonical Backend integration branch.

### 17.1 Verified host boundary in current Agent source

Inspected:
- `agent/linux/scripts/install.sh` (blob `dcbf13c7a41d2580680bf9004d2b217633e93015`)
- `agent/linux/systemd/psz-community-agent.service` (blob `c04de875693a6e4b135f3503524dd02c8aee1eed`)
- `agent/linux/sudoers/psz-community-agent` (blob `87951fdd8f9c5d6d326655b1bc2784edcf742e26`)
- `agent/linux/internal/agent/agent.go` (blob `07d185834740b4f688a3f08d4ac686dfd98b847e`)
- `agent/linux/internal/agent/bootstrap.go` (blob `87f29ba858098411eec81d3016b5c5f17c501c00`)
- Backend Agent handler/store (blobs `d3e48ce680df3b7d734a9b2715c9483bff6a0d2f` and `82e5aa6549db76e706c164c0338e0e73ee769a12`).

Observed controls:
- Installer creates a dedicated system account/group `psz-agent`, with `/usr/sbin/nologin`, locked password, no home directory and no supplementary groups (also validates pre-existing account policy).
- Agent config directory is root-owned mode 0755; credential file is owned by `psz-agent` and mode 0600.
- Agent state directory is owned by `psz-agent` and mode 0700; state file is required to be a regular file owned by the Agent UID with mode 0600.
- systemd runs as `psz-agent`, uses `UMask=0077`, `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=true`, kernel/control-group protections, `LockPersonality=true`, `MemoryDenyWriteExecute=true`, and restricts address families to Unix/IPv4/IPv6.
- The only sudo commands granted to `psz-agent` are start, stop, restart and read-only ActiveState/InvocationID inspection for the single fixed unit `psz-dedicated-server.service`. No arbitrary command, shell, unit name or path is accepted by the sudoers rules.
- Go Agent pins the API URL to an HTTPS origin, requires TLS 1.2 or newer, disables redirects, and sends the bearer credential in the Authorization header.
- Backend hashes the v1 bearer token with SHA-256 and checks credential revocation and server revocation during authentication.

These are repository source facts. They do not establish the host's actual installed permissions, kernel configuration, systemd version, filesystem mount options, server-unit security or whether the host is compromised.

### 17.2 Threats and impact

| Threat / attacker capability | Impact under current host model | Required response |
|---|---|---|
| Unprivileged local user, no Agent account access | Config directory is traversable but credential file is not readable; state directory is private. | Preserve ownership/mode checks; verify installation on supported distributions. |
| Compromise of `psz-agent` process or UID | Attacker can read the bearer credential and state, impersonate Agent, poll/ack commands and control the one allowlisted Dedicated Server unit. | Treat as full compromise of that Installation credential; revoke/fence, rotate, investigate host and server process. |
| Read-only theft of bearer token without private-key access | Bearer-only API accepts the token; token theft is sufficient for API impersonation. | TLS, strict credential isolation, rate limits, audit, revocation and rotation. |
| Theft of an Ed25519 private key stored readable by the same Agent UID | Attacker can sign as Agent as well as use the bearer token. | A signature does not add an independent security boundary if both secrets are exposed to the same attacker. |
| Root compromise | Root can read config/state, alter binary/unit/sudoers, inspect or replace Agent and server processes. | Assume host and all Installations on it compromised; remote revocation is necessary but cannot restore host trust. |
| Backend credential-store or application compromise | Attacker may authenticate as Agent if bearer digests are extracted only after obtaining the original token, but application-level compromise can bypass normal controls. | Separate DB roles, least privilege, audit, backup/restore and incident response; digest storage is not a defense against a fully compromised API runtime. |
| Network interception without TLS endpoint compromise | TLS prevents passive credential disclosure when certificate validation remains enabled. | Keep HTTPS-only validation, reject redirects, never add insecure TLS options. |

### 17.3 Ed25519 decision based on the actual boundary

The current deployment has one service UID that must read the Agent credential to send API requests. A private key stored as a normal file readable by that same UID is exposed to the same compromised process/account. Therefore, per-request Ed25519 signatures with a same-UID software key do not materially protect against the primary Agent-process/UID compromise.

A public key stored in Backend does not by itself provide proof-of-possession. A signature only adds an independent factor when the private key is protected by a meaningfully separate boundary, such as a hardware-backed key with non-exportable operations and a host threat model that excludes arbitrary signing through the compromised Agent process. No such hardware-backed facility is currently evidenced in the repository or required by the supported host baseline.

**Recommendation for the first v2 deployment:**
- Use one high-entropy, client-generated 256-bit bearer credential per Installation.
- Transmit it only over validated HTTPS and store only its SHA-256 digest in Backend.
- Persist it locally in the Agent-owned 0600 config/credential file and keep state in the Agent-owned 0700 directory.
- Do not add a same-UID Ed25519 private key or per-request signature to the initial v2 protocol.
- Remove the mandatory Ed25519 enrollment proof from §15/§16 initial v2 wire contract; the high-entropy, short-lived, one-time owner challenge plus TLS and transactional idempotency are the enrollment authorization mechanism.
- Revisit proof-of-possession only if a supported hardware-backed/non-exportable key provider is selected and its operational availability, failure behavior and Agent API are tested.

This is a design recommendation, not a change to existing v1. Existing v1 remains bearer-token based and unchanged.

### 17.4 Credential compromise and recovery runbook requirements

For any confirmed or suspected `psz-agent` UID or root compromise:
1. Owner revokes the Installation credential(s) through an authenticated owner route from a trusted device/session.
2. Backend commits the revocation fence; all subsequent requests with those credentials fail. In-flight mutation ordering must follow the common server/credential lock order.
3. Owner marks affected child servers as requiring host re-attestation/re-enrollment; do not silently reactivate the old credential.
4. Operator isolates the host from control-plane access, preserves required forensic evidence and investigates the Dedicated Server unit, Agent binary, systemd unit, sudoers file, config and state directory.
5. Rebuild or re-attest the host from trusted installation artifacts; do not treat credential rotation alone as recovery from root compromise.
6. Create a new Installation enrollment challenge and new credential only after the host trust decision. Do not reuse the old challenge, credential ID, idempotency key or local identity.
7. Record the incident, affected Installation/children, credential IDs, revocation timestamp and recovery approval without logging bearer secrets.

The Manager must display a clear compromised/revoked/re-enrollment-required state and must not offer a one-click credential reactivation.

### 17.5 Additional host-hardening checks before rollout

The current service unit already has substantial systemd hardening, but the following checks remain before calling the host boundary production-ready:
- Verify actual Dedicated Server unit runs under a distinct unprivileged account and does not expose writable executable/unit/config paths to `psz-agent`.
- Verify `psz-agent` cannot modify the Agent binary, systemd unit, sudoers policy, config directory or server unit.
- Consider systemd `ProtectProc=invisible`, `ProcSubset=pid`, `CapabilityBoundingSet=`, `AmbientCapabilities=`, `RestrictSUIDSGID=true` and syscall architecture restrictions only after confirming minimum supported systemd versions and running the existing install/rollback/systemd verification suite.
- Confirm the service state directory and all parent directories are not writable by untrusted users and reject symlink substitution.
- Add an explicit Agent self-update policy; the current fixed sudoers allowlist does not authorize self-update and should remain that way unless a separately reviewed updater is designed.
- Add an operational alert for credential revocation, repeated authentication failures, unusual command activity and Installation heartbeat loss.
- Verify backups and diagnostic bundles never contain credential files or bearer values.

### 17.6 Decision record

For the initial Installation v2 scope, the recommended baseline is **one random 256-bit bearer credential per Installation, HTTPS-only transport, digest-only Backend storage, strict local file permissions, transactional idempotent enrollment, and explicit credential rotation/revocation**. Do not add software-only Ed25519 proof-of-possession without an independent key-protection boundary.

The v2 contract must be revised to reflect this decision before implementation. This assessment does not change v1, source code, SQL, migrations, fixtures, Manager, installer, systemd files, CI, deployment or production resources.


## 18. Dedicated Server systemd privilege-boundary audit — 2026-12-26

**Status: repository-source audit; external Dedicated Server unit remains unverified.** This section checks whether the Linux Agent's fixed systemd control permission is safely bounded by the Dedicated Server unit and its executable/configuration files.

### 18.1 Verified facts in the canonical integration branch

Inspected:
- `agent/linux/scripts/install.sh` (blob `dcbf13c7a41d2580680bf9004d2b217633e93015`)
- `agent/linux/sudoers/psz-community-agent` (blob `87951fdd8f9c5d6d326655b1bc2784edcf742e26`)
- `agent/linux/systemd/psz-community-agent.service` (blob `c04de875693a6e4b135f3503524dd02c8aee1eed`)
- `agent/linux/scripts/test-sudoers-policy.sh` (blob `1b9e63d9b05d83c7c7386e0db0b912af03785f42`)
- `agent/linux/scripts/test-install-rollback.sh` (blob `7f2ed414fbb78bb96b7f8dade1efba2a1c45de7e`)
- `agent/linux/scripts/test-install-late-rollback.sh` (blob `72f308ab1bae415317b7f15be6b16eb0cbde92d2`)
- `agent/linux/README.md` (blob `a9d68271fb374f2b97bcbd7bc626c2f231f25cc2`)
- `docs/architecture/036-dedicated-server-process-bootstrap.md` (blob `99bf4a63b8da6e4a297f8349beb841efd6ba82c1`)
- `docs/architecture/050-dedicated-server-lifecycle-agent.md` (blob `6e19236d44758bd63639e0cf2e6db828bdfc4974`).

Confirmed controls:
- Agent sudoers grants exactly five commands: start, stop, restart, and read-only ActiveState/InvocationID inspection for the literal unit name `psz-dedicated-server.service`. The policy test compares the complete non-comment policy against the exact expected allowlist and rejects wildcard, extra-principal and alternate-unit rules.
- Agent installer requires `systemctl cat psz-dedicated-server.service` to succeed before installing the Agent. It refuses to overwrite an existing Agent unit, but the Dedicated Server unit is expected to pre-exist.
- Agent installer does **not** inspect or validate the Dedicated Server unit's `User=`, `Group=`, `ExecStart=`, `ExecStartPre=`, `EnvironmentFile=`, `WorkingDirectory=`, capability settings, writable paths, referenced executable ownership or referenced configuration ownership. Existence is the only check performed.
- Agent installer installs its own binary root:root 0755, config directory root:root 0755, Agent config psz-agent:psz-agent 0600, state directory psz-agent:psz-agent 0700, sudoers root:root 0440 and Agent unit root:root 0644. Existing config/state directories are rejected if their ownership/mode differs or if they are symlinks.
- Agent systemd unit runs as `psz-agent`, with `ProtectSystem=strict`, `ProtectHome=true`, `ReadWritePaths=/var/lib/psz-community-agent`, `NoNewPrivileges=true`, `PrivateTmp=true`, kernel/control-group protections and `UMask=0077`.
- Agent README states that it controls one fixed unit and does not accept shell commands, executable paths or unit names from Backend.
- The repository's lifecycle/bootstrap architecture describes a provider-neutral adapter and fake-provider tests, but explicitly does not include a real provider adapter, a UE Dedicated Server executable, or a deployed host unit.
- No `psz-dedicated-server.service` unit file or concrete server launch script exists in the inspected repository tree. The Agent unit is present; the server unit is an external host prerequisite.

### 18.2 Security conclusion

The Agent's sudoers command surface is narrow, but the privilege boundary is **not yet proven end-to-end**. The Agent can cause systemd to execute whatever command the pre-existing `psz-dedicated-server.service` defines. If that unit runs as root, references an Agent-writable executable/config/script, loads an Agent-writable EnvironmentFile, or has writable drop-ins, an attacker controlling `psz-agent` may obtain privilege escalation or alter the game server process.

This is a conditional risk, not evidence that the current host is vulnerable. The repository does not contain the external unit or its referenced files, so I cannot confirm their owners, modes, service account, capabilities or runtime behavior.

### 18.3 Required Dedicated Server unit contract before public VPS enrollment

The host installation must provide and validate a root-controlled unit with at least these properties:

- `User=psz-server` and `Group=psz-server` (or another dedicated, non-login, unprivileged server identity distinct from `psz-agent`).
- No root execution for `ExecStart`, `ExecStartPre`, `ExecStartPost`, `ExecReload` or `ExecStop` game/server commands.
- Unit file and every systemd drop-in are owned by root and not writable by `psz-agent` or the server account.
- Executable, scripts, libraries loaded from mutable application paths, configuration and EnvironmentFile are not writable by `psz-agent`; server data directories are writable only where required by `psz-server`.
- No shell or command path comes from Backend parameters. The current fixed operation allowlist and empty command parameters remain mandatory.
- Use systemd hardening appropriate to the supported distro/systemd version: `NoNewPrivileges=true`, `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `LockPersonality=true`, `MemoryDenyWriteExecute=true`, restricted address families, and a narrowly scoped `ReadWritePaths`.
- Explicitly drop Linux capabilities (`CapabilityBoundingSet=` and `AmbientCapabilities=`) unless a documented game-server requirement needs a specific capability. Do not grant broad capabilities.
- Avoid writable systemd unit search paths and writable parent directories. Verify all path components and symlinks for the unit, drop-ins, executable, scripts, EnvironmentFile and configuration.
- Server data/log/save paths must not overlap the Agent config, Agent state, Agent binary, sudoers or systemd directories.

These are proposed minimum acceptance criteria, not a claim that a concrete unit has been deployed or validated.

### 18.4 Installer validation gap and required tests

The current installer checks only that the unit exists. Before public installation, add a separate fail-closed preflight/validator that inspects the effective systemd unit and drop-ins, resolves referenced paths, verifies owner/mode and rejects unsafe service identities and writable paths. It must not silently rewrite an existing unit or modify host service policy.

The validator must reject at least:
1. Missing unit, masked unit or failed `systemctl show`.
2. `User=root`, missing/non-dedicated User, or same identity as `psz-agent`.
3. Any root-executed game/server command.
4. Unit/drop-in writable by Agent/server/untrusted group.
5. Executable, script, EnvironmentFile or config writable by Agent or untrusted group.
6. Symlink substitution or unsafe writable parent directory.
7. Broad Linux capabilities or missing required hardening policy.
8. Environment expansion or command configuration that allows an untrusted writable file to influence the root service command.

Tests must use disposable fixtures and mock systemd metadata; they must cover both safe unit acceptance and each rejection case. A real-host rehearsal on supported Linux distributions is still required because mocks cannot prove the actual systemd manager's effective properties.

### 18.5 Current decision

- Keep the exact five-command sudoers allowlist; do not broaden it.
- Do not declare the Agent-to-server privilege boundary production-ready.
- Do not enable public VPS enrollment until a root-owned, unprivileged `psz-server` unit and its complete referenced-file graph pass the validator.
- Treat a root compromise as host compromise; credential revocation cannot restore trust in the host.
- No runtime code, installer, sudoers, systemd unit, SQL, migration, test, CI, deployment or production host was changed by this documentation audit.
