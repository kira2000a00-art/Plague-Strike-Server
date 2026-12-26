# UE 5.8 Dedicated Server lifecycle transport test plan

Status: implementation plan only. This document does not add UE C++ code, change Backend behavior, or claim that any UE transport test has run.

Parent protocol: `docs/architecture/073-ue-dedicated-server-lifecycle-wire-contract.md`.

## 1. Test objective

Verify that the future UE 5.8 Linux Dedicated Server adapter implements the existing Backend HTTP contract without weakening TLS, credential handling, bounded I/O, sequence semantics, or server authority.

The test target is the UE adapter, not the TypeScript Backend handler. Backend handler fixtures and PostgreSQL integration tests remain separate verification layers.

## 2. Proposed UE module boundaries

Keep the adapter small and C++-first:

- `FPSZLifecycleClient`: owns heartbeat and per-match lifecycle state machines; exposes typed operations to the dedicated-server host.
- `IPSZHttpTransport`: narrow injectable transport boundary; production implementation wraps Unreal's `FHttpModule` / `IHttpRequest`.
- `FPSZLifecycleRequestSerializer` and response parsers: serialize exact JSON keys and parse bounded JSON responses.
- `IPSZCredentialProvider`: obtains provisioned server and process credentials from the trusted host/bootstrap integration. It must not mint identities or credentials.
- `IPSZLifecycleClock` (test seam): supplies monotonic time for timeout, heartbeat freshness and renewal scheduling tests.

Do not introduce a third-party HTTP SDK. Do not put credentials in command-line arguments, ordinary environment variables, URLs, logs, crash reports, or telemetry. Keep the production API origin in trusted server configuration; match payloads and clients cannot override it.

The adapter must not own player authority, match result calculation, score calculation, rewards, or matchmaking allocation.

## 3. Deterministic UE automation tests

Use Unreal Automation Tests for serialization, parsing, and state-machine behavior. Inject a fake `IPSZHttpTransport`, credential provider, and clock so tests do not need a live Backend.

### Request serialization

- Heartbeat emits exactly `processGeneration`, `sequence`, `status`, and `currentPlayers`.
- Lifecycle `started` / `renew` emits exactly `matchId`, `event`, `processGeneration`, and `sequence`.
- Lifecycle `completed` additionally emits exactly `outcome`.
- No unknown fields, query parameters, browser `Origin` header, or credential values in the body.
- JSON output uses UTF-8 and `application/json`; request body is at most 4096 bytes.
- All 38 vectors in `test/fixtures/dedicated-server-lifecycle-v1.json` are consumed by UE serializer/parser tests as shared data. Backend handler tests remain the oracle for HTTP status/body behavior; UE tests compare outbound request objects and inbound response parsing against the same fixture definitions.

### Response parsing

- Accept only documented status/body combinations.
- Reject invalid UTF-8, malformed JSON, missing required fields, wrong field types, unknown status values, and oversized response bodies.
- Never treat an HTTP 2xx response with an invalid body as an accepted heartbeat or lifecycle event.
- Bound response bytes before JSON parsing; do not call an unbounded convenience parser on the response stream.

### Heartbeat state machine

- First heartbeat uses the Backend-issued process generation and a valid sequence.
- Sequence increases monotonically within one process generation.
- An accepted response updates last-accepted-heartbeat time and authoritative health state.
- Timeout, connection reset, malformed response, or 5xx leaves that heartbeat unconfirmed.
- After an ambiguous result, the next heartbeat uses a later sequence; never replay the same sequence expecting idempotent success.
- A 409 `HEARTBEAT_REPLAYED` or `HEARTBEAT_STALE_PROCESS` is not success and must not refresh heartbeat freshness.

### Match lifecycle state machine

- Serialize per-match operations; do not allow concurrent sequence allocation.
- Start sequence is 0; each accepted renew/completed operation advances the sequence.
- On ambiguous result, retry the exact tuple: `matchId + event + processGeneration + sequence + outcome` (outcome only for completed).
- Do not advance sequence, change event, or change outcome until the prior event is resolved.
- Exact idempotent replay response is accepted only when its parsed response matches the requested operation.
- Stale/replayed conflict, wrong match ID, wrong event, or wrong outcome must not be treated as acceptance.

### Process restart and credentials

- A new process instance cannot reuse the previous process generation or process credential.
- Adapter startup remains non-ready until trusted bootstrap provides a current generation and credentials.
- Missing/invalid credentials fail closed; never fall back to client-supplied identity or generated local identity.
- Credentials must not appear in captured logs, errors, telemetry, or test failure output.

## 4. Transport integration tests

These tests require a controlled local HTTPS test endpoint and a platform-supported certificate setup. They are not covered by deterministic JSON fixtures.

- Valid trusted certificate and hostname: request can complete.
- Untrusted CA / expired certificate / hostname mismatch: request fails closed.
- Redirect response: request is not followed; credentials are not forwarded to another origin.
- Configured origin mismatch or unexpected host/path: request is rejected before credentials are sent.
- Connect timeout and request timeout: bounded completion; no false success.
- Connection reset before response, partial response, truncated JSON, invalid UTF-8, and oversized response: fail closed.
- Control-plane outage followed by recovery: no fabricated heartbeat or lease success; later valid response restores health.
- Verify the actual UE 5.8 Linux target's TLS behavior; do not infer it from editor/Windows tests.

A local HTTPS harness must use test-only credentials and certificates. Never point transport tests at production services.

## 5. Runtime and lifecycle integration tests

- Heartbeat freshness is measured from the last accepted heartbeat, not from a lifecycle response.
- A match cannot start before a fresh accepted heartbeat.
- While a match is active, renewals follow the configured cadence and are serialized.
- Control-plane outage stops new player admission according to the reviewed host policy and does not invent a completed outcome.
- Completion is sent only after authoritative server result finalization.
- Restart obtains a new generation through trusted bootstrap; old queued events cannot be sent with the new credential/generation tuple.

## 6. CI and evidence requirements

Keep evidence separate and label it precisely:

1. Backend fixture CI: TypeScript HTTP handler behavior against shared JSON vectors.
2. Backend PostgreSQL CI: store transaction/idempotency behavior, including the existing post-COMMIT acknowledgement-loss simulation. This is not a real TCP disconnect.
3. UE host CI: UE 5.8 Linux Dedicated Server compile plus deterministic automation tests.
4. UE transport CI: controlled HTTPS tests on the actual supported Linux target.
5. Runtime acceptance: dedicated-server process restart, credential rotation, outage/recovery and match lifecycle against a non-production Backend environment.

A passing Backend CI must never be described as a passing UE build or transport test. Record the exact commit SHA, UE version, target platform, test command, and CI run for each UE result.

## 7. Implementation order and exit criteria

1. Implement typed request/response structures and pure JSON serializers/parsers.
2. Run all shared fixture vectors through UE serialization/parsing tests.
3. Add injectable transport and deterministic heartbeat/lifecycle state-machine tests.
4. Add bounded response reading, redirect rejection, origin enforcement, and TLS verification.
5. Add process restart and credential-rotation integration tests.
6. Compile and run automation tests on UE 5.8 Linux Dedicated Server target.

Do not mark the adapter complete until steps 1–6 pass on the exact recorded commit. No production deployment or migration is part of this work.
