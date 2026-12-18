# Community Agent Backend ↔ Agent Protocol Contract Audit

**Status:** Source-backed contract audit and target proposal; implementation pending.  
**Backend branch reviewed:** fix/community-agent-owner-api.  
**Related audits:** 069, 072–081.  
**Execution boundary:** no runtime code, Go Agent code, DTOs, migrations, database, CI, deployment or Manager files changed. No tests/builds run.

## 1. Executive result

The current Backend and approved target architecture are not yet protocol-compatible.

1. Current v1 enrollment creates one community-server row and one bearer credential. Authentication resolves that credential directly to one communityServerId. The approved target is one Agent installation managing multiple attached child servers.
2. Current Agent authentication is Authorization: Bearer psza_...; DPoP is not implemented. Audits 080/081 describe proposed v2, not current behavior.
3. v1 protocolVersion typing is inconsistent: enrollment requires string "1", heartbeat/poll require numeric 1, and enrollment response returns numeric 1.
4. Poll accepts optional lastAcknowledgedSequence but the handler does not pass it to the Store; it has no effect.
5. Result accepts startedAt/completedAt and validates them, but the handler does not forward them to the Store; they are not persisted by this path.
6. Current poll commits queued → delivered before returning the HTTP response. Current branch has no delivery lease/redelivery. A lost poll response can strand a delivered command.
7. ACK/result idempotency is state-based, not complete request-fingerprint replay. Same-state repeats can be treated as duplicates without proving optional metadata matches.
8. The reviewed Go Agent is a transport-only v1 client; it lacks durable identity, DPoP, multi-child routing, journal, supervisor and crash recovery.

**Conclusion:** freeze v1 as legacy/current behavior. Implement a separately versioned v2 contract after design gates are approved. Do not extend v1 piecemeal into the multi-server topology.

## 2. Evidence reviewed

Backend branch fix/community-agent-owner-api:
- src/community-agent-http-handler.ts
- src/postgres-community-agent-store.ts
- src/community-server-owner-http-handler.ts
- src/community-agent-http-handler.test.ts
- audits 069, 072–081

Agent source evidence carried from audits 078/079, branch feature/community-agent-control-plane:
- community-agent/README.md
- community-agent/internal/protocol/client.go
- community-agent/internal/protocol/types.go
- community-agent/internal/protocol/client_test.go

Standards:
- RFC 9449 — DPoP: https://www.rfc-editor.org/rfc/rfc9449.html
- RFC 9110 — HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110.html
- RFC 9457 — Problem Details: https://www.rfc-editor.org/rfc/rfc9457.html
- RFC 7638 — JWK Thumbprint: https://www.rfc-editor.org/rfc/rfc7638.html

## 3. Identity boundaries

These identifiers must remain distinct:

| Identifier | Meaning | Authority |
|---|---|---|
| accountId | Backend owner account | Authenticated owner session/database |
| installationId | One logical Agent installation | Agent-generated, Backend-bound at enrollment |
| installationCredentialId | Backend installation credential record | Backend |
| keyThumbprint / jkt | RFC 7638 public-key thumbprint | Computed by Backend |
| communityServerId | Child game-server record | Backend attachment relation |
| processGeneration | Agent-managed runtime generation for one child | Agent-generated, Backend-fenced |
| commandId | Immutable Backend command | Backend |
| enrollmentIdempotencyKey | One logical enrollment across retries | Agent-generated, durably stored |
| DPoP jti | One HTTP proof attempt | Fresh Agent-generated value per request |
| command idempotency key | One logical owner command creation | Owner client, child-server scoped |

An installation ID, server ID, process generation, command ID or caller-supplied owner ID is never authentication. DPoP proves key possession; Backend separately authorizes the installation and named child.

## 4. Versioning and compatibility

Recommendation:
- Keep current routes under /v1 as legacy while v2 is developed.
- Introduce a separate /v2 route family for installation identity and DPoP.
- Never reinterpret a v1 credential as an installation credential.
- Never allow a DPoP-bound v2 credential to downgrade to Bearer.
- Use integer protocolVersion: 2 consistently in all v2 bodies/responses.
- Agent persists negotiated protocol version and canonical Backend origin.
- Backend publishes supported protocol versions and minimum Agent versions through a capabilities response.
- Define a deprecation window and migration plan before disabling v1.

Current v1 inconsistencies to avoid repeating:
- enrollment requires protocolVersion string "1"; heartbeat/poll require number 1; response returns number 1;
- lastAcknowledgedSequence is accepted but unused;
- startedAt/completedAt are validated but not forwarded to persistence;
- error responses use endpoint-specific { error: "CODE" } objects.

## 5. Proposed v2 route inventory

Names below are proposed, not implemented. Check the full route registry before implementation.

| Operation | Proposed route | Authentication | Scope |
|---|---|---|---|
| Capabilities | GET /v2/community-agent/capabilities | Public HTTPS, rate-limited | Deployment |
| Create pairing challenge | POST /v2/community-agent/installations/pairing-challenges | Owner session + CSRF/Origin | Owner |
| Enroll installation | POST /v2/community-agent/installations/enroll | DPoP + one-time pairing capability | Installation |
| Installation heartbeat | POST /v2/community-agent/installations/heartbeat | DPoP installation credential | Installation |
| List attached children | GET /v2/community-agent/installations/servers | DPoP installation credential | Installation |
| Poll | POST /v2/community-agent/servers/{communityServerId}/commands/poll | DPoP + child attachment | Child |
| ACK | POST /v2/community-agent/servers/{communityServerId}/commands/{commandId}/ack | DPoP + child + generation | Command |
| Result | POST /v2/community-agent/servers/{communityServerId}/commands/{commandId}/result | DPoP + child + generation | Command |
| Attach/detach child | Owner API only | Owner session + CSRF/Origin | Owner-authorized relation |

Installation heartbeat reports Agent liveness. Child heartbeat reports game-server process state. Do not merge these into one ambiguous record. Every child operation names communityServerId and Backend verifies the attachment. Agent cannot self-attach arbitrary IDs.

## 6. Enrollment contract

### Owner challenge
- Backend derives account ownership from authenticated session.
- Challenge binds owner, purpose, expiry and random one-time secret.
- Store only a digest; redeem once transactionally.
- Check expiry using database time.
- Return plaintext pairing secret once; never log it.

Current v1 source defaults pairing lifetime to 600 seconds within source-enforced bounds. Reuse for v2 only after explicit configuration review; this audit does not set v2 lifetime.

### Agent pending state
Before first request, durably store:
- installationId;
- P-256 private key in protected local storage;
- public key and expected RFC 7638 thumbprint;
- client-generated installation credential;
- enrollmentIdempotencyKey;
- pairing secret;
- canonical Backend origin and protocol version;
- immutable enrollment request fingerprint.

Commit pending state before network transmission. Never log secrets or put private keys in ordinary journal rows.

### Enrollment request and response
Proposed route: POST /v2/community-agent/installations/enroll.

Audit 080 recommends a client-generated installation credential whose digest alone is stored by Backend. Do not simultaneously specify that Agent generates the credential and Backend returns its plaintext. The final schema must choose one issuance model before DTO implementation.

Response contains only installationId, installationCredentialId, keyThumbprint, protocolVersion, heartbeat/capability metadata, and optional server time/nonce. No plaintext credential or private key.

Agent verifies returned identity and thumbprint, durably promotes pending state to enrolled state, then removes pairing secret.

### Idempotency
Same enrollment idempotency key + exact immutable request binding returns original identifiers. Changed installation ID, key thumbprint, pairing challenge, credential digest or protocol version conflicts. A consumed pairing challenge cannot enroll another installation under a new key.

Each HTTP retry uses a fresh DPoP proof and jti, preserving the logical enrollment idempotency key and request body.

## 7. Authentication and child authorization

Every protected v2 Agent request:
- uses HTTPS;
- carries Authorization: DPoP <installation-access-token>;
- carries a fresh DPoP proof;
- binds method, canonical URI, iat, jti and ath;
- includes server nonce when required by the documented nonce policy.

Backend validates:
1. one bounded DPoP proof header;
2. typ, alg=ES256, public P-256 JWK and signature;
3. htm/htu against actual request and configured public origin/proxy policy;
4. iat, nonce and ath;
5. RFC 7638 thumbprint against active installation key;
6. shared atomic jti replay protection;
7. installation credential/key status;
8. child attachment for child-scoped operations;
9. processGeneration for runtime/command operations;
10. operation-specific authorization and state.

DPoP nonce is reusable during its accepted validity window; it is not a one-time command token. jti is unique per proof. Pairing challenge is separately one-time. See audit 081.

## 8. Heartbeat contract

Keep two separate messages.

### Installation heartbeat
Reports Agent liveness and health:
- protocolVersion;
- agentVersion;
- installation generation/boot-session generation;
- monotonic sequence;
- Agent process state;
- build/capability revision;
- reportedAt as informational client time only.

Response: accepted, serverTime, nextHeartbeatSeconds, optional capability/action revision.

### Child-server heartbeat
Reports one game-server process:
- communityServerId in route;
- processGeneration;
- monotonic sequence scoped to child + generation;
- processState;
- server build, map, mode and bounded player count;
- bounded CPU/memory/disk telemetry;
- observedAt as informational client time.

Backend time is authoritative for expiry, leases and transition timestamps. Client timestamps never control authorization or ordering. Sequence is monotonic within a generation. New generation begins a new sequence space only through a defined generation transition. Backend fences stale generations on poll, ACK, result and child heartbeat.

## 9. Command lifecycle

### Immutable command envelope
Every command includes commandId, communityServerId, protocolVersion, operation, validated parameters, issuedAt, expiresAt, schema version and stable payload fingerprint.

Agent validates the operation and child scope, then durably commits the command and payload hash before ACK accepted. Same commandId with different child or payload is a protocol/security conflict; never overwrite it.

### Delivery
If leases/redelivery are implemented, semantics are at-least-once, not exactly-once. Before enabling redelivery:
- persist lease, attempt count and bounded retry/backoff;
- clear lease atomically on every transition away from delivered;
- define expiry and restart reconciliation;
- require Agent journal deduplication by commandId;
- repeated delivery never implies repeated execution.

Current v1 has no current-branch lease/redelivery. The old feature-branch implementation must not be silently ported.

### ACK
ACK accepted only after durable command persistence. ACK rejected only after durable rejection record with bounded reason code.

Repeated ACK with same command, generation, state and immutable request fingerprint returns duplicate. Changed state or fingerprint conflicts. Lost response is retried with fresh DPoP proof and same logical ACK data.

### Result
States: running, succeeded, failed. execution_unknown is a reconciliation/audit classification, not a claim that the process definitely stopped.

Agent persists result in durable outbox before sending. Retries use fresh DPoP proof and same logical result fingerprint. Backend defines repeatable running updates, immutable terminal fields, duplicate behavior, conflicting terminal behavior, timestamp semantics and persistence.

Do not treat same-state result with changed immutable payload as a harmless duplicate. Audit 077 identified this current v1 gap.

### Generation supersession
Old generation is fenced. New generation must not claim prior execution succeeded. Reconcile active command to explicit not-started or execution-unknown based on durable evidence. Never blindly requeue a command that may have executed. Any retry after reconciliation is a new owner-authorized command with a new idempotency key.

## 10. Error contract

Current v1 uses endpoint-specific { error: string }. Recommendation for v2: RFC 9457 application/problem+json with stable extension code, optional opaque requestId and retryable indicator.

Do not expose stack traces, SQL errors, credentials, pairing secrets, JWTs, internal hostnames or raw process output.

Recommended HTTP classes:
- 400 invalid schema/request;
- 401 missing, invalid or revoked credential / invalid proof;
- 403 authenticated installation lacks child attachment or permission;
- 404 unknown child/command where disclosure policy permits;
- 409 stale generation, idempotency conflict, state conflict or unsupported transition;
- 410 expired/revoked one-time pairing challenge where appropriate;
- 429 rate limited, with Retry-After when known;
- 503 authoritative database/replay store unavailable or uncertain; fail closed.

Exact error codes must be frozen with schemas. Agent must not retry all 4xx/5xx indiscriminately. RFC 9457 is a machine-readable API error format, not a debugging channel: https://www.rfc-editor.org/rfc/rfc9457.html

## 11. Retry and uncertain outcomes

- Every HTTP attempt gets a fresh DPoP jti and signature.
- Logical operations preserve idempotency key and immutable payload.
- Retry only documented transient failures: network/timeout, 429 after Retry-After, selected 5xx.
- Do not automatically retry invalid schema/proof, revoked identity, permission failure, stale generation or idempotency conflict.
- Use bounded exponential backoff with jitter; exact values require load testing.
- If commit may have succeeded but response was lost, use the operation's idempotency/reconciliation path; do not create a new logical command key.
- Replay-store ambiguous commit: do not execute protected operation; retry logical request with fresh proof.
- Client wall-clock timestamps are informational only.
- Enforce body/header/response/parameter/telemetry bounds.

## 12. Capabilities and version negotiation

Capabilities response should report supported protocol versions, minimum Agent versions, operation/schema versions, heartbeat/poll bounds, maximum message sizes, nonce policy identifier, lease/redelivery capability and deprecation metadata.

Agent fails closed on unsupported major version. Unknown additive fields may be ignored only where schema explicitly permits; security-sensitive and command-envelope objects reject unknown fields and operations.

## 13. Implementation and test gates

### Contract
- Canonical OpenAPI/JSON Schema (or equivalent) for every v2 request/response.
- One source of truth for enums, bounds, required/optional fields and unknown-field policy.
- Shared Go/TypeScript fixtures for enrollment, heartbeat, poll, ACK, result, errors and capabilities.

### Security
- DPoP vectors and two-replica replay tests from audit 081.
- Installation-key binding, rotation, revoke, owner attach/detach and clone recovery.
- Credential for child A cannot operate child B unless attachment exists.
- Owner identity never comes from Agent payload.
- No Bearer downgrade for DPoP-bound credentials.

### Reliability
- Lost enrollment response after COMMIT.
- Lost poll response and lease expiry/redelivery.
- Duplicate command ID/same payload; same ID/changed payload.
- Crash before/after journal commit, ACK, execution intent, side effect and result outbox.
- Lost ACK/result response and exact retry.
- Generation supersession during active command.
- Backend/database/replay-store outage and ambiguous commit.
- Rate limiting must not permanently block idempotency recovery.

### Operations
- PostgreSQL 19 integration tests on isolated disposable schemas.
- Multi-replica replay and command-contention tests.
- Load tests for heartbeat fan-in, poll contention, telemetry volume and bounded responses.
- Metrics for installation liveness, child state, command age, lease expiry, retries, execution uncertainty, replay failures and protocol distribution.
- No production rollout until proxy trust and release gates are verified.

## 14. Recommended target decisions

1. Preserve v1 as legacy; do not retrofit its one-server credential model.
2. Use v2 installation-scoped identity with explicitly attached child servers.
3. Use DPoP ES256/P-256, fresh proof per HTTP attempt, shared replay protection and reusable nonce semantics.
4. Separate installation heartbeat from child process heartbeat.
5. Scope poll, ACK and result to communityServerId and processGeneration.
6. Require durable Agent journal before ACK accepted.
7. Define delivery as at-least-once if leases are enabled; never claim exactly-once process execution.
8. Separate logical idempotency from DPoP jti.
9. Standardize v2 errors on RFC 9457 plus stable project code, subject to API review.
10. Define capabilities/version negotiation before mixed Agent releases.
11. Freeze schemas and cross-language fixtures before implementing routes/DTOs.
12. Do not write migrations until identity, attachment, key lifecycle, journal and migration history are jointly approved.

## 15. Verification record and limitations

**Confirmed from current Backend source:** v1 enrollment, bearer auth, one-server credential mapping, route semantics, protocolVersion type inconsistency, unused lastAcknowledgedSequence, startedAt/completedAt not forwarded, no current-branch delivery lease, and { error: string } responses.

**Carried from prior source audits:** Go Agent is transport-only/non-deployable; installation identity and DPoP v2 are design-only; old-branch lease is not current-branch behavior; ACK/result idempotency gaps remain.

**Not verified:** complete route registry collision analysis, OpenAPI generation, Go/TypeScript builds/tests, PostgreSQL 19 test execution, live proxy/multi-replica behavior, production behavior or Server Manager compatibility.

No implementation, migration, test, build, CI, deployment or database change was performed. CI status is not established by this audit.

## 16. References

- RFC 9449 — DPoP: https://www.rfc-editor.org/rfc/rfc9449.html
- RFC 9110 — HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110.html
- RFC 9457 — Problem Details: https://www.rfc-editor.org/rfc/rfc9457.html
- RFC 7638 — JWK Thumbprint: https://www.rfc-editor.org/rfc/rfc7638.html
