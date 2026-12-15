# Plague-Strike Zombie — Practical Implementation Plan

**Purpose:** turn the existing backend foundation into the smallest safe online-game backend.
**Status:** working execution plan; not a claim that the listed features are implemented.
**Engine/platform direction:** Unreal Engine 5.8; Windows, Android and iOS clients; authoritative dedicated servers.
**Current working branch:** `research/steamworks-backend-scope-audit` (PR #5, Draft, not merged).

## The rule from now on

Stop creating research documents by default. Implement one small vertical slice at a time. Research only a concrete blocker that appears during implementation. Every slice must include code, tests, CI verification and an explicit status. Do not build speculative systems before the core match loop works.

## Where the project actually stands

The backend repository is a Node.js 22+/TypeScript + PostgreSQL service foundation. The current runtime composes Steam login, PSZ sessions, Steam account linking, rate limiting, CSRF, health/readiness and the HTTP listener.

There are useful but not yet runtime-composed primitives for admission grants, reservations, internal service authentication, match-allocation persistence and Dedicated Server heartbeat registration. The current CI workflow checks TypeScript, builds the backend, runs tests and verifies PostgreSQL backup/restore against a disposable CI database.

**Not yet established:** a complete matchmaking-to-server-to-player-join flow; a hosting-provider integration; a production deployment; a UE 5.8 client or Dedicated Server build; a live PC/Android/iOS authentication and networking test.

The existing backend components and the missing integrations must not be described as a finished online backend.

## The actual launch target

Build only what is required for this loop:

1. A player signs in and receives a PSZ session.
2. The backend places eligible players into a match and owns the roster.
3. The backend allocates an official dedicated server.
4. The server proves its identity and reports readiness for the assigned match.
5. A rostered player requests a short-lived admission grant.
6. The assigned server redeems the grant and admits that player once.
7. The server reports match completion; the backend closes the allocation and records the result.

The game server is authoritative for gameplay. The backend is authoritative for accounts, matchmaking, allocation, admission and persistent player records. Community servers remain a separate product surface and must not become the authority for official matches.

## Execution order

### Stage 0 — Establish a clean implementation baseline

- Review PR #5 as a documentation-only change set; keep it Draft until its scope and claims are accepted.
- Keep the corrected gateway trust contract: player session, platform proof, backend service principal, server workload credential and admission grant are distinct credentials for distinct principals.
- Treat the current allocation and server-registry modules as primitives, not production-ready orchestration.
- Preserve the existing CI workflow. Do not claim UE or cloud verification from backend CI.

**Done when:** the team has one accepted source-of-truth plan, the relevant architecture documents agree with actual source, and the next code change has a bounded testable scope.

### Stage 1 — Make player admission issuance safe and recoverable

**Baseline audit (main at `7b599c92abca09b79a16c007689f5a72630f1de0`):** the persistence/idempotency sub-slice is already present. Migration 015 stores the issuance fingerprint and encrypted grant; `PostgresAdmissionStore.createOrGetReservation` converges concurrent retries by allocation request ID; `createReservationIssuer` recovers the original reservation, token and expiry. The issuer tests cover response-loss retry and signer failure, and PostgreSQL tests cover concurrent insert convergence and encrypted-token clearing. Do not duplicate this work.

The remaining Stage 1 gap was the player-facing session-authenticated route. It is implemented in [Draft PR #6](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/6). CI run #732 passed TypeScript typecheck, production build, the full test suite with PostgreSQL 16, and the backup/restore drill. PR #6 remains Draft and unmerged, so Stage 1 is not yet considered merged or complete.

Implement the player-facing grant issuance path using the existing PSZ session as the source of the canonical account ID.

Required work:
- Add a read-only lookup for the account's verified platform identity where the server protocol needs it; never accept account/provider identity from client JSON.
- Define and implement the trusted match, roster, allocation, server-readiness, build and protocol checks.
- Implement account-scoped idempotency for issuance. A retry after a lost HTTP response must recover the same logical issuance rather than minting an unrelated reservation.
- Persist the issuance attempt and stable reservation/grant identifiers; commit the issued state and recoverable response atomically. Protect any stored grant response as a secret and expire it promptly.
- Add a session-authenticated HTTP handler, strict request schema, browser Origin/CSRF enforcement, native Bearer-session rules, no-store responses and shared rate limits.
- Compose the route into the runtime only after store and failure-path tests exist.

**Acceptance:** unauthenticated requests fail; client-supplied account/match/server IDs cannot select authority; non-roster or unready-server requests fail; concurrent duplicate requests converge on one result; lost-response retry recovers the same grant; signer/database failure fails closed.

### Stage 2 — Establish Dedicated Server identity and one-time admission

**Backend process-fencing slice:** [Draft PR #7](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/7) now binds admission and heartbeat to the active Dedicated Server process generation.

- Registration creates independent heartbeat and `pszproc_` admission credentials at generation 1; PostgreSQL stores only their SHA-256 digests.
- The orchestrator can rotate the process credential and increment the generation atomically.
- Admission redemption authenticates with the active process credential and a shared PostgreSQL nonce claim.
- Heartbeat requires both the separate heartbeat bearer and the active process credential; its `processGeneration` must match the locked registry row. An old process cannot continue reporting liveness after rotation.
- Match allocations, admission reservations and signed ES256 grants carry `server_process_generation`.
- The PostgreSQL consume transaction locks the server row and checks the active generation before consuming the reservation and grant ID. Rotation, heartbeat and grant consumption serialize on that row.
- Generation-0 legacy rows fail closed for new process-bound grants.

**Verification:** CI run #792 passed on code commit `5489866fc5e32d142209866e35b87b4ab7323d17`: TypeScript typecheck, production build, full tests including PostgreSQL integration tests, and PostgreSQL 16 backup/restore. The latest PR head contains subsequent documentation clarification. PR #7 remains Draft and unmerged.

**Still incomplete:** secure credential delivery into the actual UE Dedicated Server, provider/orchestrator secret injection and controlled process restart, and real server lifecycle/join testing. Backend CI does not verify production deployment or UE behavior.


- Create an authenticated enrollment path for an orchestrator to register a server process against a PSZ instance and provider resource.
- Give each process generation a separately scoped workload credential with rotation and revocation. Do not reuse heartbeat credentials for admission redemption.
- Add process-generation/fencing checks so an old or replaced process cannot continue acting as the current match server.
- Add a private server-only redemption endpoint with atomic one-time grant consumption.
- Bind redemption to the intended server, match, account, build/protocol and connection attempt. A stolen grant must not be redeemable by racing an unrelated connection.
- Define safe retry behavior for a redemption whose database commit succeeded but whose acknowledgement was lost.
- Add bounded heartbeat/readiness transitions and a scheduled stale-instance reconciliation path.

**Acceptance:** only the enrolled current process can redeem; expired, wrong-server, wrong-match, wrong-generation, wrong-build and replayed grants are rejected; concurrent redemption admits at most one connection attempt; old process credentials are rejected after rotation/replacement.

### Stage 3 — Matchmaking and server allocation

- Define the minimum queue and match-formation policy for the first mode; avoid building ranking, parties or complex skill algorithms before the basic queue works.
- Make the backend the sole authority for match roster and allocation requests.
- Implement durable, idempotent allocation requests and a worker/outbox with leases and fencing.
- Add one hosting-provider adapter only after selecting a provider based on a real UE 5.8 Linux Dedicated Server prototype and measured cost/latency.
- Reconcile uncertain provider create/terminate outcomes; publish an endpoint only after authenticated game-server readiness.
- Enforce concurrency, regional, capacity and spending limits; default to no idle warm server pool unless measurements justify one.

**Acceptance:** duplicate queue/allocation requests do not create duplicate matches or servers; provider timeouts can be reconciled; players receive no endpoint before readiness; server loss and cancellation produce a deterministic recovery path.

### Stage 4 — Complete the first playable online match

- Build the UE 5.8 Windows client and Linux Dedicated Server.
- Integrate PSZ login/session and the admission protocol with the game.
- Keep gameplay authority on the server: movement validation, fire cadence, hit/damage, inventory, infection, objectives and match state.
- Add only the minimum match lifecycle and result persistence needed for one playable mode.
- Test latency, packet loss, reconnect, server crash, capacity and abuse scenarios with real packaged builds.

**Acceptance:** a small group can sign in, enter matchmaking, join an official dedicated server, play a complete round and receive a persistent result. This must be demonstrated with packaged builds, not inferred from backend unit tests.

### Stage 5 — Add launch essentials after the core loop

Add in this order when the core loop is stable:
- account recovery, account-wide session revocation and required privacy/account deletion flows;
- minimal player profile, match history and support/report handling;
- operational monitoring, backup/restore drills, incident response and spend alerts;
- platform-specific Google/Apple identity and storefront compliance work needed for mobile distribution.

Do not implement a feature merely because a research document describes it. Confirm it is required for the chosen launch scope.

## Explicitly defer

Until the first complete online match works, defer:
- battle pass, cosmetics shop, wallet, purchases and refunds;
- advanced ranking, seasons, leaderboards and complex skill matchmaking;
- friends, parties, invites, social graph and push notifications;
- analytics experimentation platform and elaborate dashboards;
- community-server web admin/control plane and community monetization;
- multiple hosting providers, multi-region orchestration and warm pools;
- optional anti-cheat vendor integrations.

These are not cancelled. They are outside the critical path for the first playable online release.

## Change and verification policy

For each implementation slice:

1. State the exact behavior being added and the files expected to change.
2. Inspect the current source and tests before editing.
3. Make one bounded change; do not mix unrelated features.
4. Add unit/integration tests for success, invalid input, authorization, concurrency and failure paths as applicable.
5. Run the repository CI and report the exact commit SHA and workflow result. If no run exists, say so.
6. Update this plan only when implementation status actually changes.
7. Never label a feature implemented, tested, deployed or secure without evidence for that exact claim.

No production secrets, provider accounts, cloud resources, billing or deployment actions are authorized by this plan.

## Immediate next implementation slice

Keep PR #6 (Stage 1) and PR #7 (Stage 2 backend process fencing) separate from `main` pending review/merge. Their backend CI runs #732 and #792 passed respectively.

The next Stage 2 slice is real process lifecycle integration: define the orchestrator's secure secret-delivery and restart contract, inject both credentials into a UE Dedicated Server without exposing them to clients or logs, and validate restart/replacement with a real process. Do not claim full Dedicated Server lifecycle integration until this is tested with a packaged UE 5.8 Dedicated Server.

Keep PR #5 separate from production runtime changes. Do not merge the research branch automatically.
