# Plague-Strike Zombie — Backend Execution Plan

**Purpose:** turn the existing backend into the smallest safe online foundation for the game. This is an execution checklist, not another research series.

## Current verified baseline (main)

- Node.js 22 + TypeScript backend; PostgreSQL is the persistent store.
- Steam ticket login, canonical PSZ accounts, opaque sessions, session rotation/revocation primitives, CSRF and shared rate limits are implemented and composed into the API runtime.
- Steam account linking is implemented and composed; EOS linking is not enabled in the runtime.
- Admission-grant signing, reservation storage/redemption primitives, match-allocation storage and Dedicated Server registry modules exist, but are not all composed into public/private HTTP routes or a running orchestration service.
- 14 SQL migrations exist.
- CI checks TypeScript, builds, runs tests against PostgreSQL 19, and verifies database backup/restore.
- There is no production deployment, hosting-provider integration, live Dedicated Server, UE build, or end-to-end match test established by this repository.

## Implementation order

### 1. Complete one secure match-admission vertical slice — first priority
- Authenticate the player from the existing PSZ session; never accept account, match, allocation or server identity from the client.
- Resolve linked platform identity and an eligible, ready allocation from trusted backend state.
- Make grant issuance idempotent and recoverable after timeouts.
- Authenticate the Dedicated Server workload separately from the player and redeem each grant once, bound to the intended match/server and connection attempt.
- Add route-level, PostgreSQL concurrency, replay, timeout/retry and fail-closed tests.
- Do not expose the flow publicly until issuance, server authentication and redemption are integrated together.

### 2. Add the minimum match lifecycle
- Create/close match records and roster from trusted matchmaking decisions.
- Track allocation attempts, server readiness, failure, drain and termination.
- Keep provider-specific hosting behind an adapter; no provider is selected yet.

### 3. Add operational essentials
- Scheduled cleanup and reconciliation workers for expired sessions, reservations, rate limits and stale server records.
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

Start Step 1 by implementing the session-authenticated player admission issuance path and its tests, while keeping it unavailable to public traffic until Dedicated Server workload authentication and one-time redemption are connected. First inspect the current session, admission, allocation and HTTP application contracts; do not change unrelated modules.
