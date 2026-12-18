# Community Agent Installation Identity and Server Topology

Status: design decision required; no schema or runtime implementation in this document.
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

## 3. Recommended identity layers

Do not use a single identifier for both a VPS installation and a game-server instance.

Recommended future model:

1. **Agent installation** — one logical installation of the Agent on one VPS/host environment. Has a random UUID `installationId`, generated once and persisted locally. It is not derived from MAC address, hostname, CPU serial, disk serial, IP address or cloud provider metadata.
2. **Installation key** — Agent-generated asymmetric key pair. Private key remains on the host in protected storage; Backend stores the public key. Enrollment and sensitive rebind/recovery operations require proof of possession, not merely knowledge of `installationId`.
3. **Managed server instance** — one game-server process/configuration supervised by an installation. Each instance has its own `communityServerId`, owner-visible label, heartbeat/process generation and command lifecycle.
4. **Owner account** — authorization remains attached to Backend session and server ownership. An installation ID or public key never transfers ownership.

This topology allows one VPS Agent to supervise multiple game-server instances without pretending that every server process is a separate physical installation. It is a recommendation, not implemented behavior.

## 4. Enrollment and recovery invariants

- Agent generates its installation UUID and asymmetric key pair locally.
- Before first network request, Agent durably persists the installation UUID, private key, pairing code, enrollment idempotency key and generated credential in protected storage.
- Backend binds the installation to the owner account established by the one-time pairing challenge. A caller-supplied owner/account ID is never trusted.
- Repeated enrollment with the same idempotency key and exact same request returns the original result; a different request under the same key conflicts.
- Repeating an enrollment after losing the HTTP response must not create a second installation or server record.
- Possession of an installation UUID alone never authorizes recovery, credential rotation, ownership change or server attachment.
- If local state is lost, the owner revokes the old installation and completes a new pairing flow. Backend does not recover a plaintext credential.
- Re-pairing an existing installation to a different owner requires an explicit owner-authorized transfer/revocation workflow; no implicit takeover.
- A server instance may be attached only to an installation owned by the same authenticated owner.
- Agent credentials should authenticate the installation; command authorization and audit should still identify the target server instance.

## 5. Snapshot and clone limitation

A software identity stored on disk is copied by a full-disk snapshot or image clone. If both clones contain the same private key and installation UUID, cryptography alone cannot distinguish them as separate machines.

Required operational rule:
- golden images must not contain an enrolled installation identity or private key;
- a cloned/restored image must run an explicit first-boot identity reset before it is allowed to contact the Backend as the original installation;
- restoring the original VPS disk may preserve identity, but concurrently starting both original and clone must be treated as a duplicate-installation incident;
- owner-visible revoke/re-enroll recovery must exist.

Do not claim perfect physical-VPS duplicate prevention. Without a trusted hardware root or provider attestation, Backend can enforce unique logical installation identity and detect conflicting activity, but cannot prove that one private key is present on only one physical machine.

## 6. Schema direction (not a migration)

Before implementation, decide whether one Agent per VPS must supervise multiple game-server instances. If yes, introduce a parent `community_agent_installations` table and link credentials to the installation; link `community_servers` to that parent as child managed instances. Preserve per-server owner authorization, process generation, command idempotency and audit scope.

If product scope explicitly guarantees one game-server instance per VPS, the existing one-to-one model can remain temporarily, but Installation identity should still be a separate entity so a future topology change does not overload `communityServerId`.

Do not add a global unique constraint to a client-supplied installation UUID until the public key proof, owner scoping, transfer, revoked-state reuse and clone-reset semantics are specified.

## 7. Release gates

- Update the Go client to the current enrollment contract and add tests for exact JSON request/response compatibility.
- Implement protected durable storage before any enrollment request is sent.
- Add installation identity and proof-of-possession verification.
- Decide and implement one-Agent-to-many-server topology or formally constrain the product to one-to-one.
- Add clone/reset and lost-disk recovery flows.
- Test duplicate concurrent enrollment, same-key retry, conflicting-key retry, revoked installation, cross-owner attachment and PostgreSQL 19 constraints.
- Run real CI and integration tests; do not treat source-level tests as executed.

No code, migration, live VPS behavior or production readiness is claimed by this architecture note.
