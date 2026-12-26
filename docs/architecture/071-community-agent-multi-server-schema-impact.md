# Community Agent Multi-Server Topology — PostgreSQL and API Impact Audit

Status: design audit for the approved target architecture; no migration or runtime changes.
Decision: one VPS/host = one Agent installation; one Agent installation = 0..N managed game-server instances.
Reviewed Backend branch: `fix/community-agent-owner-api`.

## 1. Current schema does not implement the approved topology

Migration 055 currently binds `community_agent_credentials.community_server_id` directly to `community_servers`. The active-credential unique index is per server. The Agent authentication query returns one `communityServerId` from the credential. Consequently, a single credential cannot authenticate one installation and then address multiple child server instances.

The following tables are already correctly scoped to a managed server instance and should remain instance-scoped:
- `community_server_commands` — command lifecycle and idempotency are per game-server instance.
- `community_agent_process_generations` — generation fencing is per game-server process/instance.
- `community_server_audit_events` — records actions/outcomes against a particular managed server.
- `community_servers` — owner-visible game-server instance, process state and telemetry.

The following structures currently encode the wrong identity boundary for the approved target:
- `community_agent_credentials` — credential currently belongs to a game-server row; target: credential belongs to an Agent installation.
- `community_agent_enrollment_requests` — enrollment result currently binds one challenge to one server and credential; target: enrollment binds one challenge/idempotency tuple to one installation and installation credential.
- `community_agent_credential_rotation_requests` — rotation idempotency is keyed by `community_server_id`; target: installation-level credential rotation.
- Pairing challenge currently stores `server_label`; pairing currently creates a server record immediately. Target flow must enroll the VPS Agent installation first, then create one or more managed server instances through an owner-authorized operation.

## 2. Target entity relationships

Proposed logical model (names are provisional; no SQL approved):

- `community_agent_installations`
  - `installation_id UUID PRIMARY KEY`
  - `owner_account_id` (or an owner-scoped relation consistent with existing account model)
  - human-readable installation label / host label (not a hardware fingerprint)
  - no public signing key in the initial bearer-only v2 design; the Installation credential is a random 256-bit bearer secret and Backend stores its SHA-256 digest only
  - lifecycle state, created/last-seen/revoked timestamps
  - identity version and protocol version
- `community_agent_credentials`
  - credential belongs to `installation_id`, stores token digest only
  - at most one active credential per installation for the initial design
- `community_servers`
  - add non-null `installation_id` FK after a safe backfill plan
  - each row remains one independently configured game-server instance
  - retain `owner_account_id` only if needed for compatibility/query performance; enforce consistency with installation owner, preferably via database-enforced composite key/FK or transactional invariant
- `community_agent_enrollment_requests`
  - bind idempotency key, pairing challenge, installation identity, credential identity and request digests
  - one enrollment challenge must not silently create multiple installations
- `community_agent_credential_rotation_requests`
  - installation-scoped idempotency key and replacement credential digest
- Pairing challenges
  - pair an owner-authorized VPS installation, not a pre-created game-server instance
  - any initial server instance creation is a separate authenticated owner action

Do not use MAC/IP/hostname/CPU/disk serials as identity. Host labels are mutable display metadata only.

Initial v2 authentication is bearer-only: Agent generates a 256-bit credential, transmits it only over validated HTTPS, and Backend stores its SHA-256 digest. No Ed25519 enrollment proof, public/private signing key or per-request signature is used. Revisit proof-of-possession only if a supported hardware-backed/non-exportable key provides an independent security boundary. This supersedes the earlier asymmetric-key option.

## 3. Protocol/API changes required

Current Agent authentication returns `{ communityServerId, credentialId }`. Target authentication must return `{ installationId, credentialId }`.

Every Agent-to-Backend request that acts on a game-server instance must carry an explicit `communityServerId`:
- heartbeat;
- command poll;
- command acknowledgement;
- command result.

Backend must verify in the same transaction that:
1. the bearer credential is active and belongs to the authenticated installation;
2. the requested `communityServerId` belongs to that installation;
3. the installation and child server are not revoked/disabled;
4. process generation and command state are valid for that exact child instance.

Never accept an owner/account ID from Agent JSON. The Agent installation credential authenticates the installation, not a universal right to access arbitrary server IDs.

Owner routes remain account-session authenticated. Server list/detail/command authorization must check the server's installation and owner relationship. Credential revoke/rotate become installation-level operations, while server lifecycle commands remain instance-level.

## 4. Enrollment and provisioning flow

Target sequence:
1. Owner creates a one-time VPS pairing challenge in Server Manager.
2. Agent generates `installationId`, a random 256-bit bearer credential and enrollment idempotency key locally; initial v2 does not generate an asymmetric signing key.
3. Agent persists the complete retry tuple, including the bearer credential and exact request body, in protected durable storage before network transmission. No private signing key is part of initial v2.
4. Agent enrolls the installation. Backend binds it to the owner account from the pairing challenge and stores only the credential digest; initial v2 stores no public signing key.
5. Owner creates one or more server-instance records/configurations under that installation.
6. Agent discovers/reconciles the assigned child instances and reports each instance's heartbeat independently.
7. Commands always name one child `communityServerId`; Agent dispatches to the matching local supervisor instance and returns result against that same ID.

Lost HTTP response after enrollment commit must recover the same installation and credential IDs using the exact idempotency tuple. A second pairing challenge is not a substitute for idempotent retry.

## 5. Migration strategy constraints

No migration should be written/applied until these are resolved:
- all migration histories and target ledgers reconciled across branches (067–069 are provisional branch-only migrations; canonical integration currently ends at 065);
- safe backfill mapping for existing `community_servers` and credentials;
- treatment of existing one-credential-per-server deployments;
- whether one installation can have multiple active Agent processes (target: one active Agent supervisor per installation, fenced by an installation-level generation/lease independent of each child process generation);
- credential rotation/revocation and installation revocation semantics;
- bearer token prefix/entropy, digest-only storage, enrollment idempotency binding, credential rotation/revocation and replay-safe retry semantics;
- owner transfer and account deletion behavior;
- clone/restore identity reset and duplicate-active-installation detection;
- foreign keys and owner-consistency constraints that prevent cross-owner child attachment;
- rate-limit scope changes and audit event coverage;
- Manager API/UI flow for pairing an installation separately from creating game-server instances.

The migration must be additive and reversible where possible. Do not drop current credential/server relationships until backfill, compatibility window, rollback path and integration tests are proven. Never apply to shared or production PostgreSQL as part of this audit.

## 6. Required test matrix before release

- One installation enrolls once and creates multiple child server instances.
- Installation credential can heartbeat/poll only child instances attached to that installation.
- Cross-installation server ID is rejected for heartbeat, poll, ACK and result.
- Cross-owner attachment is rejected transactionally.
- Two concurrent enrollment retries with same idempotency tuple return one installation.
- Same idempotency key with a changed pairing code, Installation ID, credential secret or any other request field conflicts.
- Credential rotation/revocation immediately fences all Agent requests for that installation.
- Installation revocation fences every child instance and cancels/reconciles in-flight commands safely.
- Stale Agent process generation cannot mutate child state or complete commands.
- Clone with copied disk identity cannot silently run concurrently as the same installation; detection and recovery behavior is explicit.
- Existing rows backfill without losing owner, telemetry, commands, process-generation history or audit references.
- PostgreSQL 19 integration tests exercise locks, uniqueness, foreign keys and rollback behavior.

## 7. Scope boundary

This architecture applies only to owner-operated Community Dedicated Servers. It does not alter official matchmaking fleet identity, matchmaking server credentials, public directory trust rules, or player identity.

## 8. PostgreSQL transaction, key and concurrency requirements

This section makes the parent/child design implementable. It is a design constraint, not an assertion that the current schema already enforces it.

### 8.1 Relational constraints

- `community_agent_installations`: primary key `installation_id`; owner account; lifecycle state; installation process/fencing generation; timestamps. Add a unique key on `(installation_id, owner_account_id)` if the child table retains its owner column for compatibility.
- `community_agent_credentials`: replace the direct server FK with `installation_id` FK; globally unique `token_digest`; enforce one active credential per installation with a partial unique index `WHERE revoked_at IS NULL`. Keep credential ID primary key and 32-byte digest check.
- `community_servers`: add `installation_id NOT NULL` after backfill. If `owner_account_id` remains, add composite FK `(installation_id, owner_account_id)` to the installation's matching unique key. This prevents a child from being attached to an installation owned by another account even if an application check is missed.
- Keep command, process-generation and audit rows child-scoped. Their child FK remains `community_server_id`; do not move command idempotency, process generation or per-server audit identity to installation scope.
- `community_agent_enrollment_requests`: unique idempotency key; unique challenge binding; unique resulting installation; unique credential binding; persist a digest of the canonical full request (including Installation ID, challenge ID, pairing-code digest and credential ID/digest). Do not persist bearer plaintext.
- `community_agent_credential_rotation_requests`: key by `(installation_id, idempotency_key)`; bind the canonical request digest and new credential ID/digest. A retry with the same key and same request returns the same logical result; same key with a different request conflicts.
- Rate-limit schema must gain an installation scope (hashed with the existing pepper) and installation-level actions for enrollment, rotation and revocation. Update the action/scope CHECK constraints in a new reconciled migration; do not mutate already-applied migration SQL.

### 8.2 Mandatory lock order

Use explicit sequential row-lock statements, not one joined `SELECT ... FOR UPDATE` whose query plan may obscure the intended acquisition order:

1. Pairing challenge (enrollment only; lock and validate unconsumed/unrevoked/unexpired).
2. Installation row.
3. Installation credential row(s), in stable credential-ID order when more than one row is touched.
4. Child server row(s), in stable UUID order when more than one child is touched.
5. Command row(s), in stable command-ID order.

For ordinary Agent operations, start at installation. Owner-session operations that mutate a child must also lock its installation before the child. No code path may acquire a parent after already locking a child. A transaction that revokes an installation and touches every child must lock all child rows in stable order before their commands. Keep transactions bounded; if revocation is too large for one bounded transaction, use a durable revocation state that immediately fences all child requests, then perform idempotent child cleanup in bounded batches.

### 8.3 Transaction boundaries and race outcomes

- **Enrollment:** lock challenge; insert or resolve the installation idempotency row; create installation and credential; consume challenge; write audit event; commit all together. The unique challenge and idempotency constraints arbitrate concurrent requests. Do not use a check-then-insert sequence without a unique constraint. Exact retry compares request digest; changed payload returns conflict. The response never contains the bearer secret.
- **Child creation/attachment:** owner-session authorization, active installation check, child insert, owner-consistency FK validation and audit event occur in one transaction while the installation row is locked. Repeating the owner idempotency key with identical payload returns the existing child; changed payload conflicts.
- **Heartbeat / poll / ACK / result:** lock installation → credential → explicit child → command (when applicable); verify credential active, installation active, child belongs to installation, child not revoked, and child process generation current before any mutation. A cross-installation child ID returns not-found/denied without disclosing ownership. Heartbeat sequence and process generation remain per child.
- **Credential rotation:** lock installation → current credential(s); reserve/resolve the installation-scoped idempotency row; insert replacement digest and revoke the prior credential in the same transaction. A concurrent Agent request either commits before rotation or sees the revoked credential after it; it must not mutate after rotation commits. Do not require locking every child merely to rotate the installation credential.
- **Installation revocation:** lock installation first and mark it revoked in the same transaction that revokes credentials. Every Agent route must check the parent state in its transaction, so parent revocation fences all children immediately even before cleanup. Cancel/reconcile outstanding commands and append per-child audit records using stable child/command ordering; cleanup may be batched after the parent fence is committed.
- **Owner command vs revoke:** owner command creation locks installation then child before idempotency/command rows. Revocation takes the same prefix, preventing a command from being queued after the installation is fenced.
- **Concurrent duplicate idempotency:** rely on a unique index plus `INSERT ... ON CONFLICT`/constraint handling, then compare the stored request digest. Never rely on a preceding `SELECT` as the concurrency guard.

### 8.4 Fencing and cross-process behavior

- Add installation-level Agent supervisor generation/lease. It fences two cloned or concurrently running Agent supervisors that present the same installation bearer credential. Child `process_generation` remains separate and continues to fence each game-server process.
- Every child operation validates both the current installation supervisor generation and that child's process generation. Installation credential rotation/revocation invalidates the installation credential; supervisor lease expiry/replacement advances installation fencing generation.
- A copied disk image cannot be cryptographically distinguished from the original by a software bearer secret alone. Define explicit clone recovery: detect competing supervisor generations, fence the older session, require owner recovery for ambiguous identity; do not claim hardware identity.
- Use PostgreSQL 19 integration tests with two or more independent connections for enrollment duplicate races, owner child-create/revoke races, heartbeat-vs-rotation, poll/ACK-vs-revoke, command-vs-revoke, and two supervisors claiming one installation. Assert both final rows and audit/idempotency records after commit/rollback.

### 8.5 Legacy backfill

- Create exactly one legacy Installation for every existing `community_servers` row, including revoked/offline rows, with `legacy_backfill` provenance. Never group servers by label, owner, IP or hostname.
- Reparent every existing credential to that one installation while preserving credential IDs, token digests, created/last-used/revoked timestamps. Do not regenerate or expose secrets.
- Preserve all child IDs, commands, process-generation history, audit events, listing metadata and owner IDs. Verify row counts and orphan counts before adding NOT NULL/composite FK constraints.
- Backfill in bounded batches under a deterministic mapping, but keep new v2 enrollment disabled until all rows satisfy the new constraints. The rollback path must retain old reads/compatibility until the new schema is proven.

