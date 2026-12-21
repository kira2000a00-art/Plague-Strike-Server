# Plague-Strike Zombie — Backend Execution Plan

**Purpose:** turn the existing backend into the smallest safe online foundation for the game. This is an execution checklist, not another research series.

## Current verified baseline (main)

- Node.js 22 + TypeScript backend; PostgreSQL is the persistent store.
- Steam ticket login, canonical PSZ accounts, opaque sessions, session rotation/revocation primitives, CSRF and shared rate limits are implemented and composed into the API runtime.
- Steam account linking is implemented and composed; EOS linking is not enabled in the runtime.
- Player admission issuance is composed at `POST /v1/admission/grant`; Dedicated Server grant redemption is composed at its private route; match allocation is available through the private HMAC-authenticated `POST /internal/matches/allocate` endpoint.
- Durable provider registration, provisioning reconciliation and Dedicated Server process bootstrap workers are implemented with provider-neutral contracts and fake-adapter tests; no real provider is integrated.
- Migrations 029–031 are merged to `main`: they persist formed matches and rosters, add trusted match start and rolling lease renewal, and persist terminal outcomes with atomic allocation release. Backend behavior is CI-verified; real UE Dedicated Server integration and live-process validation remain outstanding.
- CI checks TypeScript, builds, runs tests against PostgreSQL 19, and verifies database backup/restore.
- Trusted Dedicated Server match start and 120-second rolling allocation lease renewal are now represented by a private credential-authenticated backend route; this is CI/backend coverage only.
- There is no production deployment, hosting-provider integration, live Dedicated Server, UE build, or end-to-end match test established by this repository.

## Implementation order

### 1. Complete one secure match-admission vertical slice — first priority
- Authenticate the player from the existing PSZ session; never accept account, match, allocation or server identity from the client.
- Resolve linked platform identity and an eligible, ready allocation from trusted backend state.
- Make grant issuance idempotent and recoverable after timeouts.
- Authenticate the Dedicated Server workload separately from the player and redeem each grant once, bound to the intended match/server and connection attempt.
- Add route-level, PostgreSQL concurrency, replay, timeout/retry and fail-closed tests.
- Do not expose the flow publicly until issuance, server authentication and redemption are integrated together.

### 2. Complete the minimum match lifecycle
- [x] Persist formed match records and immutable roster from trusted matchmaking decisions.
- [x] Accept a process-credential-authenticated match-start event and atomically convert the initial admission window into a 120-second rolling lease across all ten player allocations.
- [x] Implement a reusable Dedicated Server lifecycle agent with authenticated heartbeat, match start/renew/completion calls, serialized lifecycle sequences and a control-plane watchdog (backend library; CI-verified).
- [ ] Connect the agent to the real Linux UE 5.8 Dedicated Server process and test expiry/watchdog behavior.
- [x] Persist a bounded server-authenticated match outcome; cancel unredeemed grants and atomically release all ten allocations. Reuse requires a subsequent fresh zero-player heartbeat and no active reservations.
- [x] Reconcile expired rolling match leases fail-closed through bounded maintenance: expire allocations/tickets, invalidate pending grants, and mark the server offline without inventing a match result (backend CI-verified; external scheduling and live-process validation remain outstanding).
- [ ] Implement disconnect/reconnect semantics and provider-confirmed process restart/credential rotation.
- [ ] Return a trusted public server address/travel payload and integrate UE travel.
- Keep provider-specific hosting behind an adapter; no provider is selected yet.

### 3. Add operational essentials
- Scheduled cleanup and reconciliation workers for expired sessions, reservations, rate limits, stale server records and expired match leases. The maintenance command remains externally scheduled; this repository does not configure a scheduler.
- Structured logs, health/readiness, metrics, alerts, backup/restore runbook and spend limits.
- Deploy only after secrets, database, TLS, migrations, monitoring and recovery have been tested.

### 4. Complete player-facing account operations
- Account deletion workflow and status endpoint, session-wide revocation, recovery and support/audit flows.
- Add EOS identity only after its actual login/linking proof and platform requirements are validated.

### 5. Integrate the game
- UE 5.8 client and Linux Dedicated Server integration.
- Validate Windows, Android and iOS transport/authentication separately; do not assume Steam-only mobile login or one transport works everywhere.
- Run real end-to-end match, load, reconnect and failure tests before launch.

## Working rules

- One implementation task at a time; each change includes tests and a review of affected trust boundaries.
- Prefer completing and verifying an existing module over adding another speculative subsystem.
- Keep official matches Dedicated-Server authoritative. No P2P/listen-server fallback.
- No provider, cloud resource, recurring spend or production deployment without an explicit decision.
- Mark each item implemented, CI-verified, live-tested, or not done. These states are not interchangeable.
- Research only when a concrete implementation decision cannot be safely made from the current code and authoritative documentation.

## Immediate next task

Integrate the CI-verified lifecycle agent into the real Linux UE 5.8 Dedicated Server host adapter once that target exists; then test process restart/credential rotation, disconnect/reconnect and crash-recovery behavior. Do not add skill/MMR or latency-based balancing until product rules and measured client/server telemetry exist. Keep real hosting-provider integration and paid resources gated on the UE 5.8 Linux Dedicated Server prototype and a separate explicit decision.
