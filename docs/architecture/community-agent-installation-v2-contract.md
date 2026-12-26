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
