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
