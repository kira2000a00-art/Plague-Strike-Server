# UE Dedicated Server ↔ Backend lifecycle wire contract

Status: source-derived protocol specification draft. This document does not implement a UE plugin, change the Backend API, or authorize production deployment.

Reviewed source ref: `integration/backend-full-with-steam-openid`, commit `5e755babdf9d2e81a929f55716534a72a0987fcc`.

## 1. Scope and component boundaries

The current Backend contains a TypeScript lifecycle client (`src/dedicated-server-lifecycle-agent.ts`) and HTTP handlers. It is not a UE plugin and is not part of the Go Community VPS Agent.

The future UE 5.8 Linux Dedicated Server adapter is a separate C++ runtime component. It may implement the wire contract below only after cross-language fixtures and Backend idempotency semantics are agreed. Do not port TypeScript implementation details blindly.

This contract covers official Dedicated Server process heartbeat and per-match lifecycle events. It does not cover Community Agent enrollment v2, installation identity, owner Manager APIs, player authentication, matchmaking allocation, or server provisioning.

## 2. Transport and authentication

- HTTPS only; validate certificate chain and hostname.
- Use the exact configured API origin. Do not accept an origin/path override from a game client or match payload.
- POST JSON; do not follow redirects.
- Bound connect/request timeouts and response body size. The current TypeScript client uses a request timeout but calls `response.json()` without an explicit response-size limit; the UE adapter must enforce one.
- Do not send credentials in query strings, command-line arguments, ordinary environment variables, logs, crash reports, or telemetry.
- Authentication headers:
  - `Authorization: Bearer pszsrv_<43 URL-safe characters>`
  - `x-psz-process-credential: pszproc_<43 URL-safe characters>`
- Credentials are provisioned by the trusted Backend/orchestrator flow. The UE process must not generate or self-assign its server identity or process generation.

The current handlers reject requests containing an `Origin` header. A native UE client should not send one.

## 3. Heartbeat endpoint

`POST /internal/servers/heartbeat`

Exact request object (unknown keys are rejected):

```json
{
  "processGeneration": 1,
  "sequence": 1,
  "status": "ready",
  "currentPlayers": 0
}
```

Rules:
- `processGeneration`: positive safe integer issued by the Backend bootstrap/credential-rotation flow.
- `sequence`: non-negative safe integer, strictly increasing for the current process generation. The current Backend registry accepts only values greater than the stored heartbeat sequence.
- `status`: one of `starting`, `ready`, `draining`, `unhealthy`.
- `currentPlayers`: integer from 0 through the provisioned server capacity (the registry validates the provisioned maximum; the lifecycle client also rejects values above 256).
- Current Backend handler rejects a request body larger than 4096 bytes.

Successful response (HTTP 200):

```json
{
  "status": "accepted",
  "serverInstanceId": "10000000-0000-4000-8000-000000000001",
  "serverStatus": "ready"
}
```

Known handler errors include:
- HTTP 400 `INVALID_HEARTBEAT`
- HTTP 401 `SERVER_CREDENTIAL_REQUIRED`, `SERVER_PROCESS_CREDENTIAL_REQUIRED`, `SERVER_CREDENTIAL_INVALID`
- HTTP 403 `ORIGIN_NOT_ALLOWED`
- HTTP 409 `HEARTBEAT_REPLAYED`, `HEARTBEAT_STALE_PROCESS`
- HTTP 415 `UNSUPPORTED_MEDIA_TYPE`
- HTTP 503 `HEARTBEAT_UNAVAILABLE`

### Heartbeat retry semantics — important

Heartbeat requests are **not idempotent** in the current Backend. The registry returns replay when `sequence <= stored heartbeat_sequence`; the HTTP handler maps that to HTTP 409 `HEARTBEAT_REPLAYED`. A timeout after the database commit therefore leaves the caller uncertain whether that sequence was accepted, and resending the same sequence does not return the original success.

The current TypeScript client increments the heartbeat sequence before each attempt. For a future UE adapter, after an ambiguous result:
1. Treat that heartbeat as unconfirmed.
2. Do not assume retrying the same sequence is safe or will return success.
3. Send a later sequence on the next heartbeat cycle.
4. Do not report the control plane healthy until an accepted response is received.

If stronger heartbeat idempotency is required, change the Backend store/handler contract and tests first; do not emulate it only in UE.

## 4. Match lifecycle endpoint

`POST /internal/matches/lifecycle`

For `started` and `renew`, the exact request object is:

```json
{
  "matchId": "10000000-0000-4000-8000-000000000001",
  "event": "started",
  "processGeneration": 1,
  "sequence": 0
}
```

For `completed`, the exact object additionally contains `outcome`:

```json
{
  "matchId": "10000000-0000-4000-8000-000000000001",
  "event": "completed",
  "processGeneration": 1,
  "sequence": 2,
  "outcome": "team_0_win"
}
```

Allowed values:
- `event`: `started`, `renew`, `completed`.
- `outcome`: `team_0_win`, `team_1_win`, `draw`, `no_contest`.
- `matchId`: UUID.
- `processGeneration`: positive safe integer.
- `sequence`: non-negative safe integer.

The current Backend handler rejects unknown keys and request bodies larger than 4096 bytes. The store verifies that the authenticated process owns the match, the generation is current, the server heartbeat is fresh, the match state transition is valid, and the complete 10-player allocation/roster invariants hold before accepting lifecycle transitions.

Successful responses include:
- `status`: `started`, `renewed`, or `completed`.
- `matchId`.
- `idempotent`: boolean.
- `leaseExpiresAt` for start/renew where returned.
- `outcome` for completion where returned.

Known handler errors include:
- HTTP 400 `INVALID_MATCH_LIFECYCLE_EVENT`
- HTTP 401 `SERVER_CREDENTIAL_REQUIRED`, `SERVER_PROCESS_CREDENTIAL_REQUIRED`, `SERVER_CREDENTIAL_INVALID`
- HTTP 403 `ORIGIN_NOT_ALLOWED`
- HTTP 404 `MATCH_NOT_FOUND`
- HTTP 409 `SERVER_PROCESS_STALE`, `SERVER_NOT_ACTIVE`, `MATCH_STATE_CONFLICT`, `MATCH_LIFECYCLE_REPLAYED`
- HTTP 415 `UNSUPPORTED_MEDIA_TYPE`
- HTTP 503 `MATCH_LIFECYCLE_UNAVAILABLE`

### Lifecycle retry semantics

The current store has a specific idempotent replay branch when the same match's stored lifecycle sequence and last event match the request. A matching retry can return the prior accepted semantic result with `idempotent: true`; stale/equal sequences that do not match that exact event return `MATCH_LIFECYCLE_REPLAYED`.

After an ambiguous lifecycle response, retry the exact same tuple:
`matchId + event + processGeneration + sequence + outcome (when completed)`.
Do not increment the sequence or change the event/outcome until the Backend has resolved the prior event. The current TypeScript client serializes lifecycle calls and increments its per-match sequence only after an accepted response.

Expected per-match sequence progression in the current client:
- `started`: 0
- each `renew`: next sequence
- `completed`: next sequence

Sequence state is process-local in the current TypeScript client. A process restart is a new process generation and must use the Backend credential rotation/bootstrap flow; never reuse old-generation credentials or sequence state.

## 5. Authority and lifecycle rules

- Snapshot status and connected-player count must come from authoritative local UE Dedicated Server state, never client telemetry.
- Call `started` only after the authoritative server has actually begun the match.
- Call `completed` only after the server has finalized the result. Clients must not decide winners, scores, outcomes, or rewards.
- While a match is active, renew its lease at the configured cadence. Serialize lifecycle operations so sequence order cannot race.
- If the control plane is unavailable, do not fabricate accepted heartbeats or lease renewals. Stop admitting new players and raise a health signal according to the host's reviewed policy; do not silently rewrite an active match outcome.
- A fresh accepted heartbeat is required before starting a match. The current TypeScript client measures this freshness from the last accepted heartbeat, not from a successful lifecycle call.
- Process restart must obtain a new process generation and rotated process credential through the trusted Backend flow.

## 6. Cross-language fixture and test requirements

Before UE implementation, separate deterministic HTTP contract vectors from transport/runtime tests. The shared JSON fixtures are consumed by TypeScript handler tests and UE request/response serialization tests; they do not, by themselves, exercise TLS, sockets, timers, process restart, or a live Backend.

### Shared HTTP contract vectors

The current shared-fixture PR (#161) contains 38 deterministic handler vectors: 18 heartbeat and 20 match-lifecycle cases. They cover valid requests/responses, schema and authentication rejection, malformed/invalid UTF-8/oversized bodies, origin/media/method rejection, registry/store errors, lifecycle outcomes, and selected replay/stale-process results.

The shared vectors must use non-secret deterministic values only. Keep field names, enum values, HTTP status codes and error codes byte-for-byte consistent across languages.

### UE adapter transport and runtime tests

These require UE-side automation or a dedicated transport test harness; do not claim they are covered by the current JSON handler vectors:

1. TLS certificate-chain and hostname validation failures.
2. Redirect rejection and exact API-origin enforcement.
3. Connect/request timeout, connection reset, partial response, invalid/oversized response body.
4. Control-plane outage and recovery without fabricated heartbeat or lease success.
5. Process restart, credential rotation, and incremented process generation.
6. Ambiguous lifecycle response followed by retry of the exact same event tuple.
7. Heartbeat ambiguity followed by a later sequence, not replay of the same sequence.

### PostgreSQL integration boundary

Backend store-level idempotency and post-COMMIT acknowledgement-loss behavior require PostgreSQL integration tests. PR #162 adds a real PostgreSQL store + HTTP-handler test that injects a lost acknowledgement after COMMIT; it does not simulate a real TCP disconnect. Keep that limitation explicit until a network-level test exists.

## 7. Source references and limitations

Canonical integration source files reviewed:
- `src/dedicated-server-lifecycle-agent.ts`
- `src/dedicated-server-registry.ts`
- `src/dedicated-server-heartbeat-http-handler.ts`
- `src/dedicated-server-match-lifecycle-http-handler.ts`
- `src/postgres-match-lifecycle-store.ts`
- `src/dedicated-server-lifecycle-agent.test.ts`
- `docs/architecture/050-dedicated-server-lifecycle-agent.md`

This document is a source-derived draft, not a live HTTP compatibility test. No UE Linux binary, C++ adapter, fixture suite, migration, production database, VPS, or deployment was changed or verified by writing it.
