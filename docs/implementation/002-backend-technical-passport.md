# Plague-Strike-Zombie Backend — Technical Passport

**Document type:** implementation snapshot and navigation index  
**Audited branch:** `docs/backend-technical-passport`, stacked on `fix/backend-agents-guidance` and the Backend integration line  
**Source baseline:** parent integration commit `3016e4db1f4cca2390e1f0a022dec7d316287e3b`; subsequent contents are checked against the exact PR #195 head  
**Status:** documentation snapshot; not a production-readiness declaration  
**Scope:** Backend source, PostgreSQL migrations, Linux Community Agent daemon and its control plane present in this branch. Separate unmerged PR stacks are not silently treated as integrated.

## 1. How to read this document

This passport summarizes the code and contracts in one reviewable integration snapshot. It does not replace the detailed architecture specifications, repository instructions, execution plan, migrations, or tests.

Status vocabulary:

- **Implemented in snapshot** — source, route composition, worker, migration or configuration is present in this branch.
- **CI-verified** — a stated CI run completed successfully against the exact commit being discussed. A test mentioned in a PR description is not enough if the run is still pending or belongs to an earlier SHA.
- **Designed / contract only** — a document or interface exists, but the real external integration or runtime is absent.
- **Not implemented / not verified** — no evidence in this snapshot establishes the capability.
- **Production deployed** — requires separate live-environment evidence; this passport does not claim any production deployment.

The root `AGENTS.md` and `agent/linux/AGENTS.md` remain the developer/agent instruction sources. This file does not duplicate or replace them.

## 2. Snapshot provenance and scope boundary

The audited branch includes the owner-scoped Community Server listing API, Steam OpenID browser authentication, API/runtime composition, migration-runner safety changes, and the full Linux Community Agent daemon/control plane described in section 9. It does not include the separate inventory feature chain from PR #69.

PR #154's source integration head was `5e755babdf9d2e81a929f55716534a72a0987fcc`; PR #156 adds repository guidance, and PR #195 carries this passport on top. Use live GitHub branch/commit metadata rather than stale PR body text when selecting the exact revision. The passport branch head is recorded in PR #195.

The repository default branch `main` is not equivalent to this integration snapshot. The earlier inspected main SHA was `04da1c6a6df0c30056512924701aff6dd377946d`, which predates the integration work summarized here.

This passport excludes unrelated, unmerged PR stacks unless explicitly integrated. In particular, a separate Windows Agent and PR #69's inventory feature chain are not included merely because their branches exist. The Linux Community Agent daemon is included in this audited branch and must not be described as bootstrap-only.

## 3. Technology and runtime

| Area | Evidence in this snapshot | Status |
|---|---|---|
| Backend runtime | Node.js 22, TypeScript 5.x, ECMAScript modules | Implemented |
| HTTP server | Node built-in `node:http`; no Express/Fastify dependency in `package.json` | Implemented |
| PostgreSQL | PostgreSQL 19 target; `pg` 8.23.x driver | Implemented |
| JWT / JOSE | `jose` 6.x for signed admission grants and token verification | Implemented |
| Redis | No Redis client or Redis dependency in `package.json` | Not implemented in this snapshot |
| Linux Community Agent | Go 1.23+ daemon, systemd unit, installer and durable command journal under `agent/linux` | Implemented in repository; real-VPS installation not verified |
| Unreal Engine integration | `ue-client-reference/` is reference code, not a compiled UE project | Not integrated / not device-tested |

Primary dependency and script source: `package.json`. The API creates a shared PostgreSQL pool, performs a startup `SELECT 1`, composes the runtime, starts the HTTP listener, and closes the listener and pool on SIGINT/SIGTERM. PostgreSQL TLS verification is enabled when `DATABASE_SSL=true`; configuration must be set appropriately by the deployment operator.

The repository uses explicit commands for type-checking, build, tests, migrations, maintenance and workers. Services do not automatically apply database migrations at startup.

## 4. Logical service boundaries

The implementation is a modular Node.js backend, not a deployed microservice fleet.

| Subsystem | Main implementation surface | Responsibility |
|---|---|---|
| API process and composition | `src/server.ts`, `src/server-config.ts`, `src/postgres-api-runtime.ts`, `src/api-http-application.ts` | Configuration, PostgreSQL pool, HTTP listener, runtime wiring |
| Accounts and sessions | `src/steam-auth-service.ts`, `src/session-service.ts`, `src/postgres-session-store.ts` | Provider-authenticated account resolution, opaque sessions, rotation/revocation |
| Platform identity linking | `src/account-identity-linking.ts`, related PostgreSQL stores and HTTP handlers | Session-bound provider-proof link/unlink; canonical PSZ account mapping |
| Steam OpenID | `src/steam-openid-verifier.ts`, `src/steam-openid-http-handler.ts`, challenge store | Browser-based Steam OpenID 2.0 verification |
| Mobile OIDC | `src/mobile-auth-service.ts`, `src/oidc-id-token-verifier.ts` | Conditional Apple/Google ID-token verification when audiences are configured |
| Player admission | `src/player-admission-http-handler.ts`, `src/reservation-issuer.ts`, `src/jose-admission.ts` | Issue signed, short-lived, account- and server-bound admission grants |
| Dedicated Server admission | `src/dedicated-server-admission-http-handler.ts`, `src/postgres-admission-store.ts` | Verify and atomically consume a one-time reservation |
| Server registry and lifecycle | `src/dedicated-server-registry.ts`, heartbeat/control/lifecycle handlers | Registration, heartbeat, process generation, drain/termination controls and trusted match lifecycle |
| Matchmaking | `src/postgres-matchmaking-ticket-store.ts`, `src/postgres-matchmaking-match-store.ts`, worker entry point | Queue tickets, match formation and allocation handoff |
| Provider operations | `src/postgres-provider-operation-store.ts`, provider worker | Durable provider-operation outbox, leases and retries |
| Provider provisioning | `src/postgres-provider-provisioning-store.ts`, provisioning worker | Provider-neutral provisioning intents and reconciliation contract |
| Server registration/bootstrap | registration and process-bootstrap stores/workers | Durable registration and credential/start/readiness orchestration |
| Community Agent control plane | `src/postgres-community-agent-store.ts`, `src/community-agent-http-handler.ts` | Pairing, enrollment, Agent authentication, heartbeat and command protocol endpoints |
| Community server directory | directory adapters, refresh service, HTTP handler and owner-listing route | Separate community-operated server listing; not the official match fleet |

The Community Server Directory and official Dedicated Server allocation are separate products and trust domains.

## 5. Authentication, identity and sessions

### 5.1 Canonical account model

The internal PSZ account is the canonical account identity. External provider subjects are linked identities; email is not a safe account-merge key. Account linking requires an authenticated PSZ session and proof from the provider being linked. Identity ownership conflicts must not silently merge accounts.

### 5.2 Provider capability status

| Provider | What this snapshot establishes | Important limit |
|---|---|---|
| Steam ticket | Ticket verifier and Steam login runtime wiring are present | Requires valid Steam AppID/API configuration and live provider verification |
| Steam OpenID 2.0 | Verifier, PostgreSQL challenge/response-nonce stores and browser-auth HTTP handler are implemented | Runtime route is composed only when `STEAM_OPENID_MANAGER_ORIGIN` is configured and also allowed; no live Steam round-trip is claimed |
| Apple | OIDC ID-token verifier and native/browser login + account-linking composition are implemented when an audience is configured | Uses pinned Apple issuer/JWKS and ES256; no authorization-code exchange or refresh-token storage is established here |
| Google | OIDC ID-token verifier and native/browser login + account-linking composition are implemented when an audience is configured | Uses pinned Google issuer/JWKS and RS256; no authorization-code exchange or refresh-token storage is established here |
| EOS | EOS is accepted by the provider-neutral admission claim schema and can be selected as a previously stored identity by player admission | No EOS Auth/Connect login verifier or EOS account-link proof verifier is wired into this runtime; a schema value or legacy identity row is not an enabled EOS login flow |

Do not interpret a provider name in a grant schema, identity preference list, interface or architecture document as proof that its authentication flow is enabled. EOS Auth/Connect, Friends, Lobbies, Sessions, Voice/RTC and EAC must be evaluated against the actual required platform flow before building duplicate systems; this snapshot does not establish EOS runtime integration.

### 5.3 Session controls

The session subsystem issues 256-bit random opaque bearer tokens with the `pszs_` prefix and stores SHA-256 digests, not reusable plaintext tokens. Defaults in `src/session-service.ts` are a 24-hour idle lifetime and a 30-day absolute lifetime; idle extension never passes the absolute expiry. Rotation is serialized transactionally in PostgreSQL, retires the previous token digest and permits only one concurrent rotation. Reuse of a consumed/rotated token revokes the active session. Sessions also support explicit revocation and expired-session cleanup. The lifetime values are configurable within validated bounds. Browser cookie mutations are subject to Origin/CSRF controls; the authenticator rejects requests presenting both cookie and Bearer credentials. PostgreSQL-backed rate limiting exists for selected authentication/session/linking operations. These are source-level behaviors, not evidence of production session configuration or live multi-instance testing.

## 6. Admission and Dedicated Server trust

The implemented trust boundary is:

1. The player-facing admission route authenticates a PSZ session and derives the canonical account from that session. It rejects browser-origin requests using Bearer transport and requires Origin/CSRF validation for cookie transport.
2. The Backend chooses a previously linked provider identity from trusted storage (preference order: Steam, Apple, Google, EOS), and loads the active allocation and build from PostgreSQL. The client supplies only build ID and protocol version; it cannot choose account, provider subject, match, allocation or server.
3. The Backend issues an ES256 JWT with protected type `psz-admission+jwt`, configured issuer/audience, JTI, account subject, match/server/process-generation/reservation bindings and protocol version. Issuance lifetime is configurable but bounded to 1–300 seconds in the issuer.
4. The Dedicated Server authenticates with a process-generation-scoped credential and a timestamped one-use nonce (30-second timestamp skew), verifies the grant using a preconfigured public key, and checks its server and process-generation binding.
5. PostgreSQL atomically consumes the reservation and inserts the unique grant JTI in the same transaction. A consumed reservation or duplicate JTI cannot admit a second time.

The older service-to-service reservation-issue path is separately authenticated and currently wires a Steam proof verifier; it must not be confused with the player-session admission route. The Dedicated Server has separate service credentials from player sessions. Heartbeat and lifecycle messages are authenticated and bound to the registered server and current process generation. The heartbeat endpoint accepts only the current heartbeat token + process credential pair, rejects stale generations and non-increasing heartbeat sequences, and bounds the reported player count by provisioned capacity. The lifecycle endpoint accepts only a strict JSON event shape, rejects browser Origin requests, requires both server credentials, and bounds the request body to 4 KiB.

### 6.1 Heartbeat, process generation and lifecycle

The reusable `src/dedicated-server-lifecycle-agent.ts` library defaults to a heartbeat every 20 seconds, a 5-second HTTP request timeout and a 60-second control-plane silence threshold. During an active match it sends a rolling lifecycle renewal after each accepted heartbeat. Match start is refused until a recent heartbeat has been accepted. Lifecycle events are serialized and carry a per-match sequence starting at zero; retries of an event whose response was lost can be accepted idempotently by the backend. During a match, the watchdog treats the cycle as healthy only when both heartbeat and lease renewal succeed. Its callbacks notify the host of control-plane loss/restoration; the library itself does not terminate a match or stop admissions.

The host process must explicitly construct and run this library. It is not automatically started by the API runtime, is not a UE plugin or Linux daemon, and has not been connected to a real UE 5.8 Dedicated Server. Its snapshot callback must be supplied by a trusted host adapter, not client-reported state. The lifecycle-agent tests are deterministic unit tests; they do not establish a live process connection.

The registry stores hashes of heartbeat and process credentials. Initial registration starts at process generation 1. Credential rotation increments the generation and resets the heartbeat sequence to zero; retries with the same candidate credential and expected generation are idempotent, while competing candidates conflict. Rotation is refused unless the server is in `provisioning` or `offline`, reports zero players, and has no live allocations/reservations or unresolved matches. Managed bootstrap must also have reached its ready state.

**Safety gap requiring orchestrator enforcement:** the registry's credential-rotation method checks database state and outstanding work, but it does not itself verify a provider-side stop receipt or OS process-termination proof. The architecture requires the orchestrator to obtain authoritative provider/process evidence before rotating credentials or reusing the instance. That precondition is not independently enforced by this registry method; do not treat `offline`, an expired heartbeat or an expired match lease as proof that the old process has stopped.

### 6.2 Match lifecycle and lease recovery

The backend accepts `started`, `renew` and `completed` lifecycle events. Start requires an allocated match; renewal requires an in-progress match. Both verify the exact ten-player roster and ten active allocations bound to the same server and process generation. Each accepted start/renew extends all ten allocation expiries together to a rolling 120-second lease. Completion requires an active lease and all ten allocations, then atomically persists the server-reported outcome, releases all ten allocations, cancels unredeemed reservations and clears protected grant tokens. The server remains non-reusable until a subsequent heartbeat confirms zero players; a draining server remains draining.

The backend authenticates the server that reports an outcome, but this does not independently prove the UE simulation or the truth of that outcome. The result is still a claim from the trusted Dedicated Server process. No independent replay/evidence adjudication is part of this lifecycle endpoint.

Expired pre-start allocation windows and expired in-progress leases are handled by `PostgresExpiredMatchLeaseRecoveryStore`. It uses a persistent bounded keyset cursor, per-match advisory lock and state/expiry rechecks. A consistent recovery transaction expires all ten allocations, expires/cancels pending reservations and clears their protected tokens, expires the ten matched tickets, marks the match failed, and creates no result row. Inconsistent roster, allocation, generation or shared-server state is left unchanged for operator review. Recovery is included in `npm run maintenance -- --dry-run|--apply`; the command is not a scheduler, so an external monitored schedule is still required.

One important distinction: the recovery store itself preserves the server's last reported player count, but the preceding stale-server sweep currently sets `current_players = 0` when it marks a stale instance offline. The integration test explicitly expects this behavior before process-credential rotation. That zero is stale-telemetry cleanup, not provider-confirmed disconnection. Consequently, the orchestrator must not use the cleared counter as stop evidence; provider/process termination confirmation remains a separate required gate.

PostgreSQL integration tests exist for lifecycle start/renew/completion, idempotent completion, draining behavior, stale process rejection, lease recovery and concurrent recovery-versus-late-completion. Their presence is source evidence only. Database-backed tests require `DATABASE_URL`; this passport does not claim that they ran successfully in CI or against a live UE server.

No live UE 5.8 Dedicated Server, real player join, provider-side process stop/restart, or cross-platform end-to-end match is established by this source snapshot.

## 7. Matchmaking contract

The integration line contains durable ticket intake, match formation, allocation worker and atomic allocation components. Queue intake accepts only `containment`; the default ticket lifetime is 180 seconds. The formation worker waits for at least ten waiting tickets with the same region and build, locks ten distinct accounts, and randomly assigns five players to each team. The allocator validates the persisted 5+5 roster and creates all ten allocations transactionally on one fresh, ready, idle server matching region/build and capacity (at least ten slots). The match allocation window is 15 minutes in the formation store. The worker uses bounded leases/retries; its defaults are a 60-second lease and up to 12 attempts.

This proves only the queue-to-server-allocation backend slice, not the complete competitive product. The following are not established by the match-formation implementation:

- Party grouping and party-size constraints.
- MMR/rank-confidence balancing or calibration policy.
- Latency-based scoring or region expansion voting.
- Disconnect/reconnect gameplay semantics.
- UE travel, gameplay rules, zombie classes, abilities or match simulation.

The match worker must not be described as a complete competitive matchmaking product. Detailed contract: `docs/architecture/045-matchmaking-ticket-intake.md`, `046-mutation-wars-match-formation-and-allocation.md` (historical filename; check the current playlist migration and later docs), and `048-trusted-match-start-and-lease-renewal.md`.

## 8. Provider provisioning and operational workers

The repository contains separate durable PostgreSQL workflows for provider resource creation, server registration, process bootstrap and provider-side termination. These are orchestration implementations with injected adapter contracts; they are not concrete cloud integrations.

### 8.1 Resource creation and registration

- Provisioning intent is committed before any provider call. The idempotency UUID is also the provider correlation key; retries must reconcile by exact operation metadata before issuing create.
- The worker accepts `authoritatively_absent` only with a validated provider confirmation ID. Generic not-found, eventual-consistency, timeout and ambiguous lookup outcomes must fail/retry, not trigger create.
- Before create, it commits `resource_may_exist = true`. This deliberately reserves capacity across a lost provider response or worker crash. The next attempt must rediscover the same resource; it must not blindly create another.
- A discovered/created resource is inspected and checked against PSZ ownership metadata and the immutable requested spec before its provider ID is persisted.
- The resource is handed to the idempotent server-registration outbox. Provisioning is marked complete only after registration reports a completed row and returns the matching PSZ `serverInstanceId`.
- Worker defaults include a 5-second poll, batch size 5, 60-second operation timeout, 120-second lease and 12 attempts; bounds are validated. These are code defaults, not deployed operating values.

### 8.2 Process bootstrap and readiness

After provisioning and registration both complete, the bootstrap worker creates one durable initial-start operation for the matching server and process generation. It retrieves encrypted registration credentials from the registration store, decrypts them in worker memory, and passes them to the injected adapter for delivery to a protected target-side secret store. It then requests process start using a stable idempotency key and polls provider process state.

Bootstrap is marked ready only when the provider reports the expected process generation as ready **and** the registry has received a fresh authenticated PSZ `ready` heartbeat for that same generation. A provider-side ready state alone is insufficient; an early heartbeat before the persisted start receipt does not make the server allocatable. Raw credentials are not intended to enter provider metadata, receipts, logs or API responses.

This workflow is still provider-neutral. The repository includes a deterministic in-memory fake bootstrap adapter, not an actual cloud secret manager, VM user-data integration, Linux service installer, UE process launcher or UE heartbeat client. The lifecycle-agent library and bootstrap orchestration are separate components; neither proves a real UE Dedicated Server is running.

### 8.3 Termination and provider confirmation

Termination is queued only after the registry accepts a server in `draining` or `offline`; expired allocations/reservations are cleaned up and active use is checked. The provider worker supports only `terminate_server`, uses a stable operation ID, bounded lease/retry and a timeout, and accepts completion only with a structured provider confirmation of `terminated` or `already_absent` plus a confirmation ID. The PostgreSQL store persists confirmation status, ID and timestamp. If provider termination succeeded but the worker lost its response or crashed before acknowledgement, the operation remains recoverable by lease expiry and must be reconciled idempotently. Dead-letter operations require explicit operator retry with an audit record.

The worker process integration test uses a fake adapter that records a provider-side effect, kills the worker after that effect, then verifies a restarted worker reconciles the operation without repeating the side effect and exits on SIGTERM. This is useful evidence for the orchestration/recovery pattern, not evidence of real provider termination.

### 8.4 What is not implemented or proven

No concrete cloud provider adapter is included for create, inspect, secret delivery, process start/status or termination. No provider account, VM creation, billing integration, real secret manager, vendor-specific region/machine/image allowlists, deployed autoscaling policy or production capacity policy is established by this snapshot. A provider-neutral interface or worker is not a live provisioning integration. Any real adapter must prove vendor-specific idempotency and authoritative lookup semantics, secret handling, stop confirmation and cleanup in an explicitly approved disposable environment before production use.

Worker commands are declared in `package.json`, including provider operations, server registration, process bootstrap, matchmaking and provider provisioning. Their presence does not establish that these workers are deployed or scheduled. The maintenance command is an executable, not a scheduler. Production scheduling, monitoring, alert delivery, provider credentials, network policy, cost limits and deployment evidence require separate verification.

## 9. Community Server Directory and Community Agent

### 9.1 Community Server Directory boundary

The current `src/directory.ts` contains validation for the project's normalized `PSServer` record and in-memory filtering/sorting (region, map, game mode, empty/full, free slots and sort order). It does not fetch Valve/Steam server-list data, query community servers, refresh a directory, persist a last-known-good snapshot or expose a public directory API in this integration line. No Valve query provider or upstream server-list adapter was found in the source tree.

Migration 065 and the Community Agent handler implement an **owner-scoped listing configuration**, not a public server browser. An authenticated owner can list their own servers with `GET /v1/community-servers/owned` and update listing metadata with `PUT /v1/community-servers/{communityServerId}/listing`. Listings default to hidden. The owner-configured address is not taken from untrusted Agent heartbeat data. The schema has constraints for address/ports/player capacity/region/tags and a partial index for listed, non-revoked, running servers. However, no public read endpoint or discovery ingestion/query pipeline is present here. Do not describe this as a completed public Community Server Directory.

### 9.2 Community Agent control plane and Linux daemon

The Backend includes PostgreSQL-backed one-time pairing/enrollment, digest-only Agent credential storage, credential authentication, heartbeat sequence/process-generation fencing, immediate command polling, command ACK/result transitions, owner-scoped server listing configuration and rate limiting. Routes include pairing challenge creation, enrollment, heartbeat, poll, ACK/result, owner list and owner listing update. Owner authentication uses the existing session/CSRF boundary; Agent routes use scoped bearer credentials. Command delivery is bound to a process generation and delivery lease. Heartbeat/poll defaults are 15 seconds/3 seconds; command lifetime is 120 seconds and delivery lease 30 seconds. These are code defaults, not load-tested capacity guarantees.

A Linux Go 1.23+ Agent daemon is present, beyond a one-time enrollment helper. It has a systemd service unit, guarded installer/rollback scripts, a dedicated unprivileged account, narrow sudoers permissions, HTTPS-only client (TLS 1.2 minimum, redirects disabled), heartbeat/poll loop, durable local command journal and fixed systemd unit controller. It accepts only `server.start`, `server.stop`, `server.restart` and `server.status.refresh` with empty parameters; it does not execute arbitrary shell commands or Backend-provided executable paths. Local state/config files require owner-controlled mode 0600, and interrupted execution is reported as indeterminate rather than blindly replayed. Installer and Go tests exist. This proves repository implementation and test coverage only, not installation or successful operation on a real VPS.

### 9.3 Remaining Community Agent and directory blockers

- The Backend poll endpoint responds immediately; the designed 25-second long-poll is not implemented.
- The store has an owner-command insertion method with ownership checks, idempotency and audit event, but there is no authenticated HTTP route to invoke it. Therefore owner Start/Stop/Restart/Status commands are not yet exposed through the API.
- Agent credential revocation/rotation HTTP routes are absent.
- `server.update` is deliberately rejected until signed artifact verification and rollback exist.
- Public server-browser endpoint, Valve server-list/query provider, refresh pipeline, persistent snapshot/last-known-good behavior, configuration editing and firewall management are absent from this integration line.
- The exact API/Agent contract has not been verified end-to-end against a deployed Backend and real Linux VPS. No production deployment, real process-control result, load test or production recovery exercise is established.

Implementation status and historical CI evidence are documented in `docs/architecture/055-community-agent-control-plane-implementation.md`. Its cited successful runs validate earlier PR SHAs and must not be represented as CI for this passport update or as real-VPS validation.

## 10. PostgreSQL migration inventory and safety

The migration files visible in this branch are:

- `001`–`032`: foundational admission, identity, session, registry, provider, bootstrap, matchmaking and recovery schema.
- `054`: player-inventory transition-cardinality function replacement.
- `055`–`060`: Community Agent control-plane/fencing/retention, account/mobile challenge retention and server maintenance indexes.
- `061`: rename the official matchmaking playlist to `containment`.
- `062`–`064`: provider capacity ambiguity marker, provider termination confirmation and provisioning operator audit.
- `065`: Community Server owner listing.
- `073`: Steam OpenID login challenges.

**Audit finding — versions 046–053 are absent.** The only migration files in the requested 046–065 range are 054–065. The existing legacy migration-baseline runbook explains that 046–053 belong to a separate inventory proposal chain. In this branch, migration 054 replaces `require_player_inventory_state_event()` but its prerequisite inventory schema/function chain is absent; no corresponding inventory service or inventory test files were found in the source tree. Treat 054 as an orphaned partial feature, not as an operational inventory capability. Do not import PR #69 migrations automatically: versions 055–065 collide with selected Community Agent, retention, maintenance and provider migrations in this integration line.

**Migration 056/065 rate-limit constraint sequencing:** migration 056 initially allows only `pairing_create`, `pairing_redeem`, `heartbeat`, `poll`, `ack` and `result`, while the current Community Agent owner endpoints use `owner_list` and `owner_update`. Migration 065 explicitly drops and recreates `community_agent_rate_limit_buckets_action_check` with both owner actions included. Therefore this is not a persistent schema defect after the complete ordered migration chain reaches 065. It is a temporary compatibility gap between 056 and 065: deployments must not enable the owner-list/update routes while the database is between those migration states. The reviewed owner-handler/store tests are unit-level and do not prove both rate-limit actions against a PostgreSQL database with migration 065 applied; add that integration coverage before calling the owner-list feature database-verified.

Review of migrations 057–060 and their maintenance path:
- 057 adds a full `expires_at` index for Community Agent pairing challenges, so the 24-hour cleanup predicate can include consumed and unconsumed rows; 058 and 059 add equivalent full expiry indexes for account-link, mobile-auth and account-unlink challenges while retaining the older partial active-challenge indexes.
- 060 replaces the stale-heartbeat partial index so it covers `starting`, `ready`, `allocated`, `in_match`, `draining` and `unhealthy`, and adds a separate provisioning-age index.
- The maintenance worker uses bounded batches, `FOR UPDATE SKIP LOCKED`, and independent autocommit delete statements; its hard limits are 10,000 rows per batch and 100 batches per task invocation. These bound each invocation, not total retained data or the scheduler frequency.
- PostgreSQL-backed tests inspect the 058/059 and 060 index definitions; the maintenance integration test exercises cleanup and stale-server transitions. The 058/059 index test does not include migration 057 or assert the Community Agent pairing retention index specifically. Pairing cleanup is exercised for expired unconsumed rows, but the reviewed test does not demonstrate consumed-pairing cleanup or index use.
- These integration tests are conditional on `DATABASE_URL`; their source presence is not evidence they ran successfully on the current PR head.

Detailed review of migrations 061–065:
- 061 rewrites legacy `mutation-wars` values in both matchmaking tickets and matches to `containment`, then restricts formed matches to `containment`. Ticket rows retain the generic playlist text constraint, but the current ticket store accepts only `containment`; the PostgreSQL match-formation integration test verifies the legacy data rewrite. This is consistent with the separate official Containment queue requirement.
- 062 adds `resource_may_exist` and conservatively backfills it for rows with a provider resource ID or in `pending`/`dead_letter`. The provisioning worker commits this marker before an external create call; ambiguity keeps the marker set. PostgreSQL worker tests cover lost create responses, same-operation replay, stale leases and ambiguous lookup/capacity retention.
- 063 stores provider confirmation status, ID and timestamp. The CHECK deliberately permits legacy completed rows with all three fields NULL, but new completion writes require provider evidence in `PostgresProviderOperationStore.complete()`. A PostgreSQL test explicitly verifies that a legacy completed row without evidence is not reported as confirmed.
- 064 creates the operator audit table without a cascading FK so evidence survives operational-row cleanup. `retryDeadLetter()` records actor, action and outcome in the same transaction as the retry decision; integration coverage includes a server-unavailable retry outcome and audit cleanup.
- 065 adds owner-configurable listing metadata, defaults visibility to hidden, validates required public fields and creates an index restricted to listed, non-revoked, running servers. Owner updates are scoped by both server ID and authenticated account ID, and the audit event is written in the same SQL statement. Owner-list reads are bounded to 100 rows. The handler validates listing input, requires the owner session/CSRF on updates and rate-limits both owner actions. The current tests cover these controls primarily with unit fixtures; they do not prove the complete owner flow against PostgreSQL after applying 055, 056 and 065 together.
- The 061, provider provisioning, and other PostgreSQL integration tests are conditional on `DATABASE_URL`. Their existence does not establish that they ran on the current PR SHA.

Migration 073 — Steam OpenID browser challenges and replay protection:
- Creates one-use browser challenges storing only SHA-256 state hashes, binding the exact `return_to` and `realm`, with a database-enforced maximum five-minute lifetime.
- Creates a globally unique `response_nonce` store. The verifier checks Steam's fixed HTTPS endpoint, exact callback binding and realm, canonical SteamID, required signed fields, nonce age/future skew, then performs `check_authentication` with redirects disabled and a bounded timeout. It records the provider nonce only after a valid provider response; the unique primary key prevents replay across API instances.
- Callback flow requires the state cookie and callback state to match, verifies the provider assertion, atomically consumes the challenge, then authenticates the verified SteamID. The state cookie is Secure, HttpOnly and SameSite=Lax for the top-level cross-site callback.
- The maintenance allowlist includes both expired Steam OpenID challenges (24-hour grace period) and expired provider response nonces. The 073 indexes support these expiry scans.
- Reviewed verifier and HTTP-handler tests cover signature rejection, callback/realm mismatch, replay, nonce freshness, duplicate parameters, origin restrictions, and failed-closed provider errors. However, `postgres-steam-openid-challenge-store.test.ts` uses a mocked pool; no PostgreSQL-backed test applying migration 073 and exercising unique nonce insertion / atomic challenge consumption was found. Treat this as a concrete integration-test gap, not a demonstrated runtime failure.
- Migration 073 is present after the unresolved 066–072 version gap. The migration runner rejects unknown versions recorded in a target database; do not assume a target with a 073 ledger entry is compatible until its historical ledger and checksums are audited.

Historical reconciliation of migration versions 066–072 (PR/branch evidence, 2026-12-27):
- The canonical integration migration directory contains 001–032, 054–065 and 073; it contains no SQL migration numbered 066–072. The absence is a repository-tree fact, not proof that no deployed database has such ledger entries.
- Version 066 is actively contested by at least three unmerged proposals: PR #69 uses it for `server_registration_admission_credential_hash`; PR #111 uses `066_expired_match_recovery_expiry_indexes.sql` with `recovery_scan_id` as the second index key; PR #112 uses `066_expired_match_inspection_indexes.sql` with `match_id` as the second key. PRs #111 and #112 are themselves different SQL proposals sharing 066. Do not combine or renumber them by guesswork.
- PR #165 proposes porting PR #69's original 21 migrations 046–066 to 075–095 (+29), because canonical 054–065 and 073–074 already occupy their intended integration history. It also adds architecture documents 068–072; these are document IDs, not SQL migration versions. PR #165 remains open Draft and unmerged, based on PR #164.
- **SQL equivalence verified (2026-12-27):** all 21 source/port pairs were fetched from PR #69 head `43fc2c3dc9dd2219ea940987e46efb462291ab29` and PR #165 head `8be963d7e78bf87be2779dd4e3a4d2019ef0f0c8`. Every corresponding Git blob SHA is identical. The +29 remap therefore changes filenames/version numbers, not SQL contents or intra-block order.
- **Scope correction:** source migration 066 is `066_server_registration_admission_credential_hash.sql`, not an inventory migration; PR #165 carries it unchanged as migration 095. It alters `server_registration_outbox`. Treat 095 as a separate server-registration schema change and verify its runtime consumer/dependency independently; PR #165 does not change the registration-worker runtime source.
- **Exact-head CI verified:** GitHub Actions run [51953223905](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/51953223905) is associated with PR #165 head `8be963d7e78bf87be2779dd4e3a4d2019ef0f0c8`. Both `verify` and `linux-community-agent` jobs completed successfully. The verify job completed dependency installation, type-check, production build, PostgreSQL 19 migration test database creation, `npm test`, and disposable PostgreSQL backup/restore. `src/migration-runner.test.ts` uses `MIGRATION_TEST_DATABASE_URL` to apply the complete migration directory in numeric order, apply it a second time, and reject checksum drift; the workflow creates the separate `psz_migration_test` database for that test. This validates a fresh disposable PostgreSQL 19 chain at that exact SHA, not any existing deployment ledger or production target.
- **PostgreSQL behavior coverage in the five changed test files:** catalog seed/constraints and repeatability (075); ownership/provider constraints and selected Steam identity/link lifecycle cases (076–078, 086–088, 090–092, 094); valid-history backfill and fail-closed orphan-history detection (087, with prerequisite migrations 075–080, 083–084 and 086); purchase-origin migration rollback and enforcement (085); and dedicated-server registry test isolation from the independent 075–095 schema block. The full migration-runner test executes the complete ordered chain, but that is not equivalent to behavior assertions for every trigger/function.
- **Coverage still incomplete:** the dedicated schema tests do not directly exercise the behavior of migrations 081–082, 089 and 093; the inventory behavior fixtures do not apply every migration in the 075–095 block as one complete production-shaped schema. Migration 095 also has no dedicated behavior test in this PR. The full-chain CI test proves ordered application/reapplication and checksum consistency on a clean disposable database, not those omitted feature-level semantics.
- **Important implementation boundary:** PR #165 changes only migrations, five architecture documents, CI configuration, and five test files. Its base PR #164 and its head do not contain `src/postgres-player-inventory-store.ts`, `src/player-inventory-command-gateway.ts`, `src/inventory-command-http-server.ts`, or `ops/postgres/runtime-roles.sql`. The original PR #165 versions of architecture documents 070–071 overstated implementation status by describing the inventory store, command gateway, loopback worker, runtime-role grants and worker CI as present. **Correction verified in the latest PR #165 head** `a15d00abfde7d7707517b14ff9325b135ab0f1b3`: document 070 now labels the work as schema port only and runtime implementation absent; document 071 labels the worker as proposed design only and removes the unsupported claim that worker-specific CI exists. The SQL schema is ported; the full runtime inventory subsystem and least-privilege role provisioning are still not ported by PR #165.
- Additional historical Community Agent branches reveal 057/058/067–069 proposals: feature-branch 057 owner-command rate limit duplicates canonical 057's purpose under a different version; feature-branch 058 command-delivery leases are not present on the current owner-API branch, whose delivery recovery uses `last_transition_at` and `deliveryLeaseSeconds`; owner-API 067 duplicates the old 057 owner-command rate-limit change; owner-API 068/069 are child-server-scoped and not directly portable to the installation-scoped v2 design. These findings are documented in PR #158's architecture reconciliation audit, but they do not establish any deployed ledger state.
- PR #158's document ID 072 (`072-community-agent-migration-history-reconciliation.md`) and PR #165's document ID 072 (`072-api-postgresql-connection-guardrails.md`) are separate documentation proposals. Resolve documentation numbering/ownership when integrating those branches; do not confuse either with migration 072.
- Current evidence does not identify a canonical SQL migration for 067, 068, 069, 070, 071 or 072. Keep those versions unresolved for target-ledger purposes. Before any release, inspect each supported target's `schema_migrations` version/name/checksum and compare against exact historical SQL blobs. The read-only Render database inspected in PR #154 had no application tables or migration ledger and was not confirmed as the active Backend target; it cannot resolve this question.

Static review of 055–065 confirms their intended schema changes and dependencies, but does not prove application to a target database. In particular, 061 updates legacy `mutation-wars` ticket/match rows to `containment`; 062 conservatively marks pending/dead-letter provisioning operations as potentially existing provider resources; 063 adds provider termination evidence fields and a consistency constraint while allowing legacy completed rows with no evidence (the application must still refuse to treat those as confirmed); 064 intentionally keeps operator audit history independent of provisioning-row retention; and 065 adds owner-controlled listing metadata, hidden by default.

Gaps `033`–`053` and `066`–`072` are not proof that a version was never used. The integration runbook records conflicting, unmerged migration proposals and version collisions. Never fill a gap, import a competing migration, or renumber a migration based on assumption.

The migration runner validates filenames and duplicate versions, uses a PostgreSQL advisory lock, records SHA-256 checksums, rejects unknown or changed applied versions, and commits each migration with its ledger row in one transaction. Its tests cover duplicate versions, checksum drift and refusal to treat an untracked populated public schema as empty. The PostgreSQL-backed migration test is skipped when `DATABASE_URL` is absent; no live database run or exact-head CI result is claimed here.

A real target database still requires a read-only inventory and an explicit baseline decision before any migration. No production migration is claimed or authorized by this document.

Primary references: `docs/architecture/023-postgres-migrations-and-readiness.md`, `docs/runbooks/legacy-postgres-migration-baseline-audit.md`, `src/migration-runner.ts`, `src/migration-runner.test.ts`, and the migration SQL files themselves.

## 11. Security and data-handling principles

The implemented design uses several distinct controls rather than relying on a single authorization check:

- Authenticate the principal and authorize the requested operation separately.
- Keep provider secrets, service keys, signing keys and encryption keys out of clients and source control.
- Use parameterized SQL and transactional state transitions.
- Bind credentials and grants to account/server/process-generation context.
- Use cryptographic randomness, digests for bearer credentials, signed grants, bounded expiry and atomic one-time consumption.
- Authenticate service-to-service requests with HMAC and replay-resistant nonce handling where that protocol is used.
- Apply CSRF/Origin checks to browser cookie-session mutations.
- Validate external request schemas at HTTP boundaries and bound request sizes.
- Keep provider side effects outside open database transactions; reconcile ambiguous outcomes using stable operation IDs.
- Do not treat client telemetry, provider reports, or a missing heartbeat as authoritative proof of gameplay truth or process termination.

This is not a claim that a complete anti-cheat detector, wallhack/aimbot classifier, production SOC, or platform-wide integrity system exists. Those remain separate design/implementation work.

## 12. CI and verification evidence

The package scripts expose type-check, production build, unit/integration tests and deployment-script checks. The repository CI configuration includes PostgreSQL-backed verification and backup/restore checks.

**Exact-snapshot caveat:** PR #154's description says an earlier CI run was still running on an earlier SHA and explicitly requires a new run for its then-current head. PR #156 is a documentation-only change and its description records source/document review, not a new successful runtime CI run for the final stacked head. Therefore this passport does not claim that the exact snapshot commit `3016e4db1f4cca2390e1f0a022dec7d316287e3b` passed the full CI suite. Check the GitHub Checks tab for the exact head before marking it verified.

A passing disposable PostgreSQL test does not prove production database availability, live provider behavior, real VPS process control, UE build integration, cross-platform transport, load capacity or disaster recovery at production RPO/RTO.

## 13. Deployment and release status

This snapshot is a source/integration review line, not a production deployment.

Not established here:

- Production API host, production secrets and final TLS/proxy topology.
- A selected and exercised cloud provider adapter or paid Dedicated Server fleet.
- A confirmed production PostgreSQL target and applied migration history.
- External maintenance scheduler, monitored backup/WAL archive/PITR and successful restore on the actual target.
- Production metrics, alert routing, on-call procedure and verified spend guard.
- Compiled UE 5.8 Windows/Android/iOS clients and Linux Dedicated Server.
- Real Steam, Apple, Google or EOS platform round-trips across all target devices.
- Live matchmaking, game transport, reconnect, load and crash-recovery tests.

No production deployment, migration, provider resource creation or paid service is authorized by this document.

## 14. Primary navigation

- `README.md` — repository's current Server Directory scope and implementation entry points.
- `ARCHITECTURE.md` — architecture index; some legacy playlist wording may require later correction.
- `AGENTS.md` — Backend repository engineering and security instructions.
- `agent/linux/AGENTS.md` — scoped Linux Agent instructions.
- `docs/implementation/001-backend-execution-plan.md` — implementation priorities and outstanding vertical-slice work.
- `docs/architecture/001-server-topology-and-player-flows.md` — logical topology and Steam/EOS/backend ownership boundaries.
- `docs/architecture/042-pre-release-readiness-gates.md` — pre-release gaps and legal/platform gates.
- `docs/architecture/055-community-agent-control-plane-implementation.md` — Community Agent implementation boundary.
- `docs/runbooks/legacy-postgres-migration-baseline-audit.md` — migration history conflict and baseline runbook.

Update this passport when the canonical integration branch changes materially. Keep implementation facts tied to source/tests and keep design-only work explicitly labeled.

## 15. PR #165 inventory migration port — verification evidence

PR #165 ports the 21 SQL files from source migrations 046–066 to destination migrations 075–095. A blob-SHA comparison on the reviewed source and destination snapshots found 21/21 exact SQL-content matches; the migration filenames/versions are shifted by +29. This is a content-preservation result, not proof that the new runtime feature set is implemented.

The PR adds `src/postgres-inventory-integrity.test.ts` to exercise real PostgreSQL behavior for the grant-consistency and canonical-payload deferred triggers, worker-role table/function privileges, and category deactivation waiting on the active-definition row lock. The first CI attempt exposed an incomplete fixture (missing required `ownership_authority`); the fixture was corrected to use `ownership_authority = 'psz'` and to apply migration 078 before migration 087.

On PR #165 commit `19159c3d2fbcb5af711e8aedd596b6a92fd6ba01`, Server Directory CI run [52087547184](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/52087547184) passed both `verify` and `linux-community-agent`. The verify job included type-check, production build, PostgreSQL 19-backed test suite, and disposable database backup/restore.

Migration 095 adds a nullable `server_registration_outbox.admission_credential_hash` constrained to lowercase 64-character hexadecimal values. Existing registration runtime code continues to persist and decrypt `admission_credential_ciphertext`; its bootstrap path compares the decrypted credential's SHA-256 digest with `server_instances.admission_credential_hash`. The newly added outbox hash column is not consumed or populated by that runtime code in the reviewed snapshot. This is a schema/runtime integration boundary, not evidence that the existing server-instance credential verification is absent.

A follow-up test was added to `src/postgres-server-registration-store.test.ts` to verify the nullable legacy-compatible value, acceptance of a lowercase 64-character hash, and rejection of an uppercase representation. It is on PR #165 commit `24d096a7becab5069ab458a93ec756bcf4e442bb`; CI run 52087877344 was queued when this passport update was prepared. Do not mark that follow-up test as verified until the exact-commit run completes successfully.

PR #165 remains Draft and unmerged. The inventory SQL port does not implement an inventory HTTP service, command gateway, transactional store, or runtime worker. No production migration or deployment is claimed.
