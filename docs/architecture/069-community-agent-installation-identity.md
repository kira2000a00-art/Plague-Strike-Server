# Community Agent Installation Identity and Server Topology

Status: **approved target architecture** (user confirmation, 2026-12-18). Implementation pending; no schema or runtime implementation is claimed.
Scope: owner-operated Community Dedicated Servers only. This is not the official matchmaking fleet.

## 1. Verified current model

The current Community Agent schema and API use `community_servers` as both:
- the owner-visible managed server record;
- the identity boundary to which one Agent credential is attached;
- the target for heartbeat telemetry and lifecycle commands.

The credential table has a foreign key to `community_servers`, and the partial unique index allows one active credential per community server. The current enrollment transaction creates one community server and one Agent credential from one pairing challenge.

Therefore the current data model is effectively one Agent registration per Community Server record. It does not model a distinct VPS installation parent or multiple game-server instances managed by one Agent.

## 2. Enrollment protocol branch mismatch

Backend branch `fix/community-agent-owner-api` has the newer enrollment recovery contract:
- Agent generates a 32-byte random `psza_` credential before enrollment.
- Agent generates and persists a UUID `enrollmentIdempotencyKey`.
- Agent sends `protocolVersion: "1"`, `pairingCode`, `enrollmentIdempotencyKey`, and `agentCredential`.
- Backend stores only the SHA-256 digest of the credential and returns server/credential IDs, not the secret.

The separate branch `feature/community-agent-control-plane` contains an older Go transport client:
- its enrollment request contains only `protocolVersion` and `pairingCode`;
- it expects Backend to return `agentCredential` and `heartbeatIntervalSeconds`;
- it has no durable local enrollment state or credential storage.

These contracts are incompatible. The Go client must not be integrated or released against the newer Backend until it is updated with the current request/response schema and durable persistence. Do not merge the feature branch wholesale; it also carries unrelated delivery-lease work and migration conflicts.

## 3. Approved target topology and identity layers

Do not use a single identifier for both a VPS installation and a game-server instance.

Approved target model:

1. **Agent installation** — one logical installation of the Agent on one VPS/host environment. Has a random UUID `installationId`, generated once and persisted locally. It is not derived from MAC address, hostname, CPU serial, disk serial, IP address or cloud provider metadata.
2. **Installation credential** — Agent-generated random 256-bit bearer secret. Backend stores only its SHA-256 digest; the credential authenticates one Installation over validated HTTPS.
3. **Managed server instance** — one game-server process/configuration supervised by an installation. Each instance has its own `communityServerId`, owner-visible label, heartbeat/process generation and command lifecycle.
4. **Owner account** — authorization remains attached to Backend session and server ownership. An installation ID or bearer credential never transfers ownership.

This topology allows one VPS Agent to supervise multiple game-server instances without pretending that every server process is a separate physical installation. The user has approved this as the target architecture. It is not implemented behavior.

**Credential design clarification (supersedes the earlier asymmetric-key proposal):** the initial v2 release uses one high-entropy, Agent-generated bearer credential per Installation, transmitted only over validated HTTPS; Backend stores its SHA-256 digest. It does not use Ed25519 enrollment proof, a software signing key or per-request signatures. Revisit proof-of-possession only if a supported hardware-backed/non-exportable key provides an independent security boundary and is separately tested. See `community-agent-installation-v2-contract.md` §§16–17.

## 4. Enrollment and recovery invariants

- Agent generates its installation UUID and 256-bit bearer credential locally. The initial v2 design does not generate an asymmetric signing key.
- Before the first network request, Agent durably persists the installation UUID, bearer credential, pairing code, exact enrollment request and idempotency key in protected storage. No private signing key is part of initial v2.
- Backend binds the installation to the owner account established by the one-time pairing challenge. A caller-supplied owner/account ID is never trusted.
- Repeated enrollment with the same idempotency key and exact same request returns the original result; a different request under the same key conflicts.
- Repeating an enrollment after losing the HTTP response must not create a second installation or server record.
- Possession of an installation UUID alone never authorizes recovery, credential rotation, ownership change or server attachment.
- If local state is lost, the owner revokes the old installation and completes a new pairing flow. Backend does not recover a plaintext credential.
- Re-pairing an existing installation to a different owner requires an explicit owner-authorized transfer/revocation workflow; no implicit takeover.
- A server instance may be attached only to an installation owned by the same authenticated owner.
- Agent credentials should authenticate the installation; command authorization and audit should still identify the target server instance.

## 5. Snapshot and clone limitation

A software identity stored on disk is copied by a full-disk snapshot or image clone. If both clones contain the same bearer credential and installation UUID, the Backend cannot distinguish them as separate machines from those copied software identities alone.

Required operational rule:
- golden images must not contain an enrolled installation identity or bearer credential;
- a cloned/restored image must run an explicit first-boot identity reset before it is allowed to contact the Backend as the original installation;
- restoring the original VPS disk may preserve identity, but concurrently starting both original and clone must be treated as a duplicate-installation incident;
- owner-visible revoke/re-enroll recovery must exist.

Do not claim perfect physical-VPS duplicate prevention. Without a trusted hardware root or provider attestation, Backend can enforce unique logical installation identity and detect conflicting activity, but cannot prove that one bearer credential is present on only one physical machine.

## 6. Schema direction (not a migration)

The approved topology is one Agent installation per VPS/host environment supervising zero or more managed game-server instances. The target relational model requires a parent `community_agent_installations` entity and child `community_servers` records linked to it. Agent credentials authenticate the installation, not an individual game-server instance. Every heartbeat, poll, ACK, result and owner command must identify and authorize the target `communityServerId` within that installation; a credential alone must never let an Agent act on another installation's server.

This is a contract-level change from the current implementation, where an Agent credential maps directly to one `community_servers` row. The API and Store must be redesigned together: authenticate installation identity, then scope every operation to a child server instance. Preserve owner authorization, process generation, command idempotency and per-server audit scope. Do not add a compatibility shim that silently treats one installation as multiple independent credentials.

`installation_id` must be globally unique as the primary key of the Installation row; that uniqueness prevents identifier collisions but is not an authentication or authorization mechanism. Every operation must still authenticate the bearer credential and verify owner/child relationships transactionally. Specify revoked-ID reuse, owner transfer and clone-reset semantics before exposing any endpoint that accepts a caller-supplied Installation ID; possession or knowledge of the UUID alone never proves identity.

## 7. Implementation sequence and release gates

- Update the Go client to the current enrollment contract and add tests for exact JSON request/response compatibility.
- Implement protected durable storage before any enrollment request is sent.
- Add installation identity and bearer-credential verification, durable enrollment idempotency and transactionally enforced child scoping. Do not add software-only proof-of-possession to initial v2.
- Implement the approved one-Agent-to-many-server topology consistently across PostgreSQL, Backend API, Go Agent and Server Manager.
- Add clone/reset and lost-disk recovery flows.
- Test duplicate concurrent enrollment, same-key retry, conflicting-key retry, revoked installation, cross-owner attachment and PostgreSQL 19 constraints.
- Run real CI and integration tests; do not treat source-level tests as executed.

No code, migration, live VPS behavior or production readiness is claimed by this architecture note.


## 8. Approved cardinality and explicit boundaries

- VPS/host installation : Agent installation = 1:1 logical relationship.
- Agent installation : managed game-server instances = 1:N; N may be zero during initial setup or maintenance.
- Managed server instance : owning installation = exactly 1.
- Owner account : installations and managed servers = 1:N, with ownership enforced by Backend session authorization and database checks.
- A game-server process is not an Agent installation. Restarting/recreating a game-server process must not silently create a new installation identity.
- One Agent may supervise multiple independent game-server configurations/processes on the same VPS. Cross-VPS management by one Agent is out of scope.
- Official matchmaking fleet credentials and infrastructure remain separate from community VPS Agent identities.
- Do not apply migrations until all migration branches are reconciled and the API/Store transaction model is reviewed.
