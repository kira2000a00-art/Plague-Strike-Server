# Community Agent v1 Transport Compatibility Audit

Status: source review only; no runtime tests executed by this audit.
Reviewed refs:
- Backend: `fix/community-agent-owner-api` at `9dcae251b3c3d0902b10af55c39bb542e5e2c3d0`
- Go transport: `feature/community-agent-control-plane` at `a912a0b68f1eb37a67381eae44941e7c98a09b53`

Scope: compare the Backend HTTP handler contract with the existing Go transport types, request construction and tests. This document does not approve either branch for release.

## 1. Findings

### Blocker — enrollment request and response are incompatible

Backend `POST /v1/community-agent/enroll` requires exactly:
- `protocolVersion: "1"` (JSON string);
- `pairingCode`;
- `enrollmentIdempotencyKey` (UUID);
- `agentCredential` (client-generated `psza_` token).

Backend stores only the SHA-256 digest of the credential and returns:
- `communityServerId`;
- `credentialId`;
- `protocolVersion: 1` (JSON number).

The current Go client sends only `protocolVersion` and `pairingCode`. Its response type additionally requires `agentCredential` and `heartbeatIntervalSeconds`, neither of which Backend returns. The existing Go enrollment test encodes this obsolete response expectation.

Required correction: generate the credential and idempotency UUID on the Agent, persist the exact retry tuple securely and durably before the first request, then send the four required fields. Treat the returned IDs as identifiers only; never expect the secret back from Backend. Enrollment must be retryable with the exact same tuple after a timeout or lost response.

### Blocker — API error JSON field names differ

Backend error responses use `{ "error": "..." }`. The Go `APIErrorBody` currently decodes `errorCode`, `message` and `requestId`. Consequently, Go receives HTTP status but loses the machine-readable error code for current Backend responses.

Required correction: align the Go error decoder with the actual Backend envelope, or deliberately version and change the Backend contract. Do not silently support two undocumented shapes. Preserve HTTP status and `Retry-After`; message/request ID should remain optional unless Backend actually supplies them.

## 2. Endpoint compatibility matrix

| Endpoint | Request compatibility | Response compatibility | Result |
|---|---|---|---|
| `POST /enroll` | **No** — Go omits idempotency key and client credential; version is string but other required fields are absent | **No** — Go expects secret and heartbeat interval that Backend does not return | Release blocker |
| `POST /heartbeat` | Field names and JSON version type align in the reviewed types; Backend accepts the documented optional telemetry fields | Success response fields align | Structurally compatible; validate value constraints |
| `POST /commands/poll` | Required fields align; Backend optionally accepts `lastAcknowledgedSequence`, which Go omits | Command envelope fields align in reviewed types | Structurally compatible |
| `POST /commands/{id}/ack` | Field names and allowed states align | `status` response aligns | Structurally compatible |
| `POST /commands/{id}/result` | Field names and allowed states align; Go may send timestamps which Backend validates but does not currently forward into the Store call | `status` response aligns | Partial semantic mismatch: timestamps are accepted but not persisted by this handler |
| Error responses | Go expects a different JSON envelope | Machine-readable error code is lost | Release blocker |

“Structurally compatible” means only that the reviewed JSON shapes line up. It is not evidence of successful end-to-end execution.

## 3. Additional correctness checks required in Go

1. Validate UUID syntax for command IDs and process generations before constructing requests; do not rely on Backend rejection alone.
2. Keep strict operation/parameter allowlists. Never turn command parameters into arbitrary shell commands.
3. Do not persist credentials in plaintext config, logs, command-line arguments, crash dumps or ordinary application logs.
4. Enrollment state must be crash-safe: persist credential, idempotency key and pairing code/retry state atomically before sending; clear pairing material only after a definitive outcome.
5. Add tests for HTTP 201 first enrollment, HTTP 200 exact retry, 400 malformed/missing fields, 401 invalid/expired pairing code, 409 idempotency conflict and superseded credential.
6. Add contract tests for Backend error envelope and every endpoint's request/response JSON. Include unknown fields, malformed UUIDs, oversized bodies, timeout-after-commit and response-loss retry.
7. Resolve the timestamp semantic gap: either persist `startedAt`/`completedAt` in Backend Store/audit or stop sending these fields and document their absence. Do not imply they are recorded today.

## 4. Safe implementation sequence

1. Port only the Go protocol transport package onto a fresh branch based on the current Backend owner-API branch. Do not merge the old feature branch wholesale.
2. Correct enrollment types, method signature and tests to match the Backend contract exactly.
3. Correct the API error decoder.
4. Add a protocol contract test suite. Run `go test ./...`, `go vet ./...` and `go build ./...` in an environment that actually executes them.
5. Keep secure local credential persistence, installation identity, process supervision and durable command journal as separate implementation gates. The transport package alone is not a deployable Agent.

## 5. Explicit non-claims

- This is a static source comparison; no Go command or Backend test was executed as part of this audit.
- No VPS, live Backend, PostgreSQL 19 instance or Manager UI was exercised.
- The Go Agent remains non-deployable until secure persistence, supervisor, durable command handling and recovery are implemented.
- The one-Agent-to-many-server topology is the approved target architecture; the v2 API and runtime implementation remain proposed/not implemented.


## 6. Canonical PR #154 integration contract check (2026-12-26)

A separate check of the current canonical integration ref `integration/backend-full-with-steam-openid` found that its Backend and its checked-in Linux Agent bootstrap are structurally compatible with each other, but both still use the older one-step enrollment contract:

- `agent/linux/internal/agent/bootstrap.go` sends only `protocolVersion: "1"` and `pairingCode`.
- `src/community-agent-http-handler.ts` accepts exactly those fields, creates the credential server-side, and returns `communityServerId`, `credentialId` and the plaintext `agentCredential`.
- The Agent preflights the destination and writes a new mode-0600 config, but it does not persist a client-generated credential and idempotency key before the first request. If the Backend commits enrollment and the HTTP response is lost, the Agent cannot recover the same generated secret using the same request tuple.

The owner-API branch's newer four-field enrollment request and digest-only credential storage are not wire-compatible with the current integration Agent. Do not transplant that handler alone or change only one side of the contract. The approved installation identity and 1:N server topology require the Backend schema, enrollment API, durable Agent retry state, installation-scoped bearer authentication, strict child scoping and Manager flow to be changed together. The initial v2 contract is bearer-only: it does not include Ed25519 enrollment proof, a software signing key or per-request signatures.

This section records source inspection only; it is not a live Backend or VPS test.

## 7. Canonical integration source comparison against the v2 installation contract (2026-12-26)

Reviewed canonical integration source at `5e755babdf9d2e81a929f55716534a72a0987fcc`. This is a static source comparison; no Go tests, Backend tests, VPS, or live database were executed for this section.

Source refs:
- Go Agent config/runtime: `agent/linux/internal/agent/agent.go` — `07d185834740b4f688a3f08d4ac686dfd98b847e`.
- Go enrollment: `agent/linux/internal/agent/bootstrap.go` — `87f29ba858098411eec81d3016b5c5f17c501c00`.
- Go protocol tests: `agent/linux/internal/agent/agent_protocol_test.go` — `e270e3b85a122f2ee29aa950b96798341a46042e`.
- Go enrollment tests: `agent/linux/internal/agent/bootstrap_test.go` — `13988c2321de92dfe54c98b36bd7a258888e0f6b`.
- Backend HTTP handler: `src/community-agent-http-handler.ts` — `d3e48ce680df3b7d734a9b2715c9483bff6a0d2f`.
- Backend PostgreSQL Store: `src/postgres-community-agent-store.ts` — `82e5aa6549db76e706c164c0338e0e73ee769a12`.
- Current schema: `migrations/055_community_agent_control_plane.sql` — `4dce30490eda40a9ff9121608a6c7b03fd90ab4f`; owner-listing extension: migration 065 — `6e2807ad08164bf599017ee3294d6fc5b9bfa1af`.

### 7.1 Current v1 enrollment is internally compatible

The checked-in Go Agent and canonical Backend agree on the existing v1 enrollment exchange:
- Pairing code prefix is `pszp_`; the Go bootstrap validates that prefix.
- Go sends exactly `{ protocolVersion: "1", pairingCode }` to `POST /v1/community-agent/enroll`.
- Backend accepts exactly those two fields, creates the `psza_` bearer credential server-side, and returns `communityServerId`, `credentialId`, `agentCredential`, and numeric `protocolVersion: 1`.
- Go validates that response and writes the returned credential to a new mode-0600 config file.

This is current v1 compatibility, not v2 compatibility. The v1 bootstrap has no client-generated Installation ID, credential ID, credential secret, idempotency key, or durable exact-request retry tuple before network I/O. If Backend commits enrollment and the response is lost, the Agent cannot replay the same client-generated credential because Backend generated the secret.

### 7.2 v2 incompatibility matrix

| Layer | Canonical integration implementation | Required initial v2 contract | Required change |
|---|---|---|---|
| Credential format | Pairing `pszp_`; Agent bearer `psza_`; Backend validates/stores digest for `psza_` | Pairing `pszv_`; Agent-generated 256-bit bearer `pszi_`; Backend stores SHA-256 digest only | Versioned token validators, generation and digest storage; do not silently accept v1 credentials on v2 routes |
| Enrollment request | Two fields: string `protocolVersion: "1"`, `pairingCode` | Six fields: integer `protocolVersion: 2`, `challengeId`, `pairingCode`, `idempotencyKey`, `credentialId`, `credentialSecret` | Add v2 request schema, strict validation, canonical request digest and transactional idempotency |
| Enrollment response | Backend-generated plaintext `agentCredential` plus `communityServerId` and `credentialId` | IDs and state only; never return the bearer secret | Agent generates and persists secret before request; Backend returns no secret |
| Enrollment persistence | Go writes config after a successful response; no durable pending enrollment tuple exists | Agent durably persists Installation ID, credential, challenge/pairing data, idempotency key and exact body before first request | Add crash-safe pending/enrolled/recovery-required local enrollment state and exact retry |
| Backend identity | `AgentIdentity = { communityServerId, credentialId }`; `authenticateAgent` resolves one child server | `{ installationId, credentialId }`; child selected explicitly per operation | Introduce Installation and InstallationCredential entities; do not map an Installation credential to a default child |
| Database ownership | Migration 055 attaches `community_agent_credentials.community_server_id` directly to `community_servers`; pairing challenge stores owner and `server_label`; redemption creates the child server and credential together | Installation parent, installation-scoped credentials and enrollment-idempotency records; child servers created separately by owner-session flow | Additive parent schema, deterministic one-to-one legacy backfill and owner-consistency constraints; migration 065 only adds listing fields and does not implement Installation topology |
| Heartbeat | `POST /v1/community-agent/heartbeat`; body has process generation, sequence, process state and telemetry but no child ID | `POST /v2/community-agent/instances/{communityServerId}/heartbeat` | Explicit child route/path binding plus same-transaction Installation-to-child authorization |
| Poll | `POST /v1/community-agent/commands/poll`; body has protocol version and process generation only | `POST /v2/community-agent/instances/{communityServerId}/commands/poll` | Poll each assigned child independently; no implicit/default child |
| ACK/result | v1 paths identify command ID; bodies identify process generation/state but not child ID | v2 ACK/result routes include explicit `communityServerId` path scope | Validate command, child, Installation and process generation in one transaction |
| Agent config | One `AgentCredential`, one `CommunityServerID`, one fixed `SystemdUnit`, one `StatePath` | Installation identity/credential plus a registry of 0..N child configurations | Replace single-server config with installation config and validated child registry; preserve fixed allowlisted service operations |
| Agent runtime state | One `State` with a single sequence, InvocationID, process generation, pending command and completed-command list | Independent process generation, heartbeat sequence and command journal per child | Move runtime state to child-keyed durable records; restart of one child must not reset sibling state |
| Manager flow | Pairing challenge accepts `serverLabel` and enrollment immediately creates one server | Owner creates Installation/challenge first, then creates child servers separately | Add owner-session Installation and child-management routes/UI; enrollment must not create a child |

### 7.3 Additional implementation constraints

- The current Go `Command` response includes `communityServerId`, and the Agent checks it against its one configured server ID. Preserve this fail-closed child check, but move it to the per-child registry; never dispatch a command based only on an installation credential.
- Current Go Systemd control is intentionally restricted to `psz-dedicated-server.service`. Multi-server support must use a trusted, validated per-child unit mapping and matching least-privilege service policy. Never accept a unit name or shell command from a Backend command payload.
- Current Go HTTP client enforces HTTPS, TLS 1.2 minimum, redirect rejection and bounded response reads. Preserve those controls for every v2 request. Current non-2xx handling retains only the HTTP status; v2 implementation needs a strict, bounded parser for the documented stable error envelope without logging secrets.
- Current command state is durably written with a temporary file, fsync, atomic rename and directory fsync. Reuse the proven persistence pattern, but isolate state by child and add a separate durable enrollment transaction state machine.
- Current owner routes list and update individual Community Servers. They do not create an Installation, create an Installation-scoped challenge, attach children to an Installation, rotate an Installation credential or revoke an Installation.

### 7.4 Safe implementation order

1. Freeze the v2 JSON/error schemas, token prefixes and route contract; add shared non-secret fixtures before runtime changes.
2. Design PostgreSQL Installation, InstallationCredential and enrollment-idempotency tables against the full reconciled migration ledger. Keep child command/process/audit tables child-scoped.
3. Implement Backend v2 enrollment and child-scoped handlers/Store transactions, including cross-installation denial and installation revoke/rotation fencing.
4. Implement Agent durable enrollment state and installation credential persistence; verify exact retry after simulated lost response.
5. Replace single-child Go config/runtime with an installation supervisor and per-child state, process generation, sequence, command journal and fixed allowlisted service-unit mapping.
6. Implement owner Manager Installation-first workflow and child creation/assignment.
7. Run Go unit/race tests, Backend handler tests, PostgreSQL 19 concurrency/migration tests, then controlled multi-child VPS acceptance. Keep each evidence layer separate.

Do not implement v2 by changing only the Go Agent or only the Backend handler. Do not port the owner-API branch handler without the schema, Agent durable retry state, child-scoped authorization and Manager workflow. No runtime or migration change is authorized by this audit.

