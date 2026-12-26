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
- all migration numbers 055–069 reconciled across branches (068/069 are marked provisional);
- safe backfill mapping for existing `community_servers` and credentials;
- treatment of existing one-credential-per-server deployments;
- whether one installation can have multiple active Agent processes (target should be one active Agent process per installation, enforced with fencing/lease semantics);
- credential rotation/revocation and installation revocation semantics;
- public-key algorithm, encoding, signature payload canonicalization, nonce/replay protection and key rotation;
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
