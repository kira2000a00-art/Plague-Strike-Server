# Plague-Strike Zombie — Server Directory

- `src/postgres-community-agent-store.ts` and `src/community-agent-http-handler.ts`: partial PostgreSQL-backed Community VPS Agent pairing, one-time enrollment, bearer authentication, heartbeat, command polling and acknowledgement; see `docs/architecture/055-community-agent-control-plane-implementation.md` for security boundaries and remaining release blockers.

Initial backend foundation for the community dedicated-server browser.

## Current scope

- `src/contracts.ts`: internal API contracts for normalized server records.
- `src/steam-client.ts`: server-side HTTP adapter for Valve's `ISteamApps/GetServerList/v1/`.
- `src/refresh-service.ts`: provider-neutral single-cycle refresh orchestration with validation, overlap protection, last-known-good snapshot preservation, and explicit confirmation before accepting an empty directory.
- `src/refresh-loop.ts`: opt-in sequential refresh loop with configurable polling interval, capped exponential retry backoff, and AbortSignal-based shutdown.
- `src/refresh-loop.test.ts`: deterministic tests for scheduling, retry backoff, reset after recovery, shutdown, and invalid configuration.
- `src/refresh-service.test.ts`: tests for refresh success/failure, malformed data, duplicate IDs, empty lists, concurrency, and storage errors.
- `src/file-store.ts`: atomic JSON-file snapshot storage for self-hosted deployments with a persistent local volume.
- `src/file-store.test.ts`: persistence, corruption handling, validation, stale marking, and concurrent-write tests.
- `src/file-backed-handler.ts`: composition of the file-backed store with the public HTTP handler.
- `src/file-backed-handler.test.ts`: end-to-end in-process test from persisted snapshot to HTTP response.
- `src/http-handler.ts`: framework-neutral read-only HTTP API for server list and status; storage read failures return a generic HTTP 503 without leaking internal errors.
- `src/admission.ts`: provider-neutral dedicated-server admission orchestration and replay-store contract.
- `src/postgres-admission-store.ts`: PostgreSQL store that locks the assigned server and validates its live heartbeat and exact active allocation before creating/reusing a reservation; consumption atomically enforces one-time admission and erases the protected grant envelope.
- `src/reservation-issuer.ts`: internal reservation issuer binding a provider-verified player identity and trusted match allocation to an ES256 admission grant; invoked only through the authenticated private service route.
- `src/reservation-issue-gateway.ts`: framework-neutral gateway that requires authenticated service permission before resolving a trusted player session/allocation and issuing a reservation.
- `src/dedicated-server-admission-http-handler.ts`: HMAC-authenticated Dedicated Server endpoint that verifies a server-bound ES256 grant and atomically consumes it once.
- `src/dedicated-server-heartbeat-http-handler.ts`: bearer-token-authenticated Dedicated Server heartbeat endpoint; the registry stores only the SHA-256 token digest and rejects non-increasing sequence numbers.
- `src/dedicated-server-control-http-handler.ts`: optional, isolated HMAC-authenticated orchestrator API for registering provider-created servers, draining/terminating instances, and triggering a bounded stale-heartbeat sweep.
- `src/dedicated-server-registry.ts`: provider-neutral server lifecycle registry; guarded termination invalidates the heartbeat credential and atomically enqueues an external provider termination operation.
- `src/postgres-provider-operation-store.ts`: PostgreSQL outbox with bounded SKIP LOCKED claims, per-operation leases, retry scheduling, stale-lease recovery, safe error codes, dead letters, health summary and explicit operator retry.
- `src/postgres-provider-worker-registry.ts` and `migrations/017_provider_worker_registry.sql`: retained DB-backed worker lifecycle, periodic heartbeat, degraded/recovered health state, stale-process detection and graceful-stop state.
- `src/provider-operation-worker.ts`, `src/provider-operation-worker-runtime.ts` and `src/provider-operation-worker-main.ts`: standalone provider worker with bounded concurrent claims, per-operation timeout signals, retry/backoff, aggregate health logging and graceful SIGINT/SIGTERM shutdown.
- `src/provider-operation-worker-config.ts`: isolated worker environment validation, trusted absolute adapter module path and lease/timeout safety bounds.
- `src/provider-operation-worker-main.ts`: installs SIGINT/SIGTERM handlers before asynchronous startup, passes a startup AbortSignal to the adapter factory, and closes PostgreSQL on startup cancellation.
- `src/provider-operation-worker-main.test.ts`: verifies idempotent shutdown-signal handling and listener cleanup.
- `src/provider-operation-worker-process.integration.test.ts`: launches the compiled worker as a child process, simulates a crash after a provider side effect, verifies idempotent reconciliation after lease expiry, and checks SIGTERM shutdown.
- `npm run worker:provider-operations`: starts the compiled standalone worker after `npm run build`; startup fails closed unless a trusted provider adapter module is configured.
- `docs/architecture/034-provider-operation-worker-process.md`: worker process lifecycle, adapter contract, environment, supervision, deployment boundaries and heartbeat monitoring.
- `migrations/016_provider_operation_outbox.sql`: durable provider-operation outbox and lease constraints.
- `docs/architecture/033-provider-operation-outbox-and-reconciliation.md`: transaction boundary, retry policy, lease recovery, idempotency and deployment requirements.
- `src/reservation-issue-gateway.test.ts`: verifies authentication happens before identity resolution and issuance, and failures fail closed.
- `src/trusted-reservation-command.ts`: strict request parser and resolver that derives identity only from a provider-verified proof and maps it to a canonical PSZ account. The current API runtime injects Steam only for trusted reservation issuance; an EOS verifier is not wired.
- `src/postgres-player-account-identity-store.ts`: read-only PostgreSQL lookup for supported Steam/EOS provider subjects; the current runtime uses the Steam verifier for reservation issuance, not an EOS verifier.
- `src/account-identity-linking.ts`: generic authenticated-session-bound, expiring, single-use identity link/unlink orchestration. The current runtime enables Steam and conditionally Apple/Google when audiences are configured; EOS verifier wiring is not implemented.
- `src/account-identity-link-http-handler.ts`: framework-neutral HTTP adapter supporting browser cookie sessions (Origin + CSRF) and verified native Bearer sessions, with bounded JSON bodies and an injected shared rate limiter.
- `src/account-identity-link-http-handler.test.ts`: HTTP adapter tests for session-derived identity, origin/CSRF enforcement, rate limiting, provider restrictions, challenge-bound Steam flow, native Apple/Google linking, linked-identity listing and proof-verified unlink.
- `src/postgres-account-link-rate-limiter.ts`: shared fixed-window PostgreSQL rate limiter with separate account and trusted-client scopes plus expiry cleanup.
- `PostgresAccountIdentityLinkStore.cleanupExpiredChallenges()` and `cleanupExpiredUnlinkChallenges()`: bounded store-level cleanup helpers for link and unlink challenges.
- `src/postgres-maintenance.ts` and `npm run maintenance -- --dry-run` / `npm run maintenance -- --apply`: bounded cleanup of expired service nonces, rate-limit windows, account link/unlink and Apple/Google mobile-login challenges after a 24-hour grace period, and expired/revoked sessions after 30 days. The CLI is not self-scheduling; production requires a trusted external scheduler. Audit records are intentionally not deleted until an approved retention policy exists.
- `src/postgres-account-link-rate-limiter.test.ts`: PostgreSQL integration coverage for concurrent requests, account/client scopes, and cleanup.
- `src/postgres-account-identity-link-store.ts`: atomic PostgreSQL storage for Steam/EOS/Apple/Google identity records, link/unlink serialization, configured-login last-identity protection, challenge consumption and audit-event persistence. The public API does not currently enable EOS linking.
- `src/postgres-account-identity-link-store.test.ts`: PostgreSQL integration coverage for session binding, one-time use, conflicts, unlink replay protection, concurrent unlink serialization, last-identity guard and audit atomicity.
- `src/account-identity-linking.test.ts`: challenge/session binding, challenge-specific Steam ticket identity, and fail-closed proof tests.
- `migrations/006_account_identity_linking.sql`: one-time challenge storage and append-only successful-link audit table.
- `migrations/007_account_link_provider_binding.sql`: persists the selected provider on each challenge and invalidates pre-migration pending challenges.
- `migrations/008_account_link_rate_limits.sql`: shared account/client rate-limit buckets.
- `docs/architecture/012-account-link-rate-limiting.md`: rate-limit model, trusted client-key boundary, defaults, and cleanup requirements.
- `docs/architecture/011-secure-account-identity-linking.md`: account-link trust boundaries, flow, and deployment limitations.
- `src/postgres-player-account-identity-store.test.ts`: PostgreSQL integration coverage for linked and unlinked identities.
- `migrations/005_account_platform_identities.sql`: unique provider-subject-to-account mapping constraints.
- `docs/architecture/010-canonical-platform-account-mapping.md`: canonical account-linking rules and the separate account-link workflow boundary.
- `src/steam-ticket-verifier.ts`: concrete server-side Steam Publisher Web API ticket verifier using a fixed Valve endpoint, configured AppID, ticket identity, bounded timeout, and server-only key.
- `src/steam-ticket-verifier.test.ts`: verifies request construction, provider response handling, invalid ticket rejection, and fail-closed network behavior.
- `docs/architecture/009-steam-ticket-verification.md`: Valve Steam ticket verification details and EOS identity distinction.
- `src/trusted-reservation-command.test.ts`: verifies provider separation, verified-subject use, strict body schema, and fail-closed behavior.
- `src/match-allocation-http-handler.ts`: HMAC-authenticated internal endpoint for atomic server allocation of an already-formed match roster.
- `src/postgres-matchmaking-ticket-store.ts` and `src/matchmaking-ticket-http-handler.ts`: session-bound durable player queue ticket intake, status lookup and cancellation; account requeue is blocked while the initial allocation window or an active match lease remains valid.
- `src/postgres-matchmaking-match-store.ts`, `src/matchmaking-worker.ts`, `src/matchmaking-worker-runtime.ts` and `src/matchmaking-worker-main.ts`: durable Mutation Wars 5v5 match formation, randomized 5+5 teams, leased allocation retries and handoff to the existing atomic Dedicated Server allocator. Only the exact `mutation-wars` playlist is enabled; no skill/MMR, latency scoring, parties or region fallback.
- `src/postgres-match-lifecycle-store.ts` and `src/dedicated-server-match-lifecycle-http-handler.ts`: current-process-credential-authenticated match start, rolling 120-second lease renewal and terminal outcome/completion. Completion stores one bounded outcome, cancels outstanding unredeemed admission grants, releases all ten allocations atomically and waits for a subsequent fresh zero-player heartbeat with no live reservations before returning the server to ready.
- `src/postgres-match-lifecycle-store.test.ts` and `src/dedicated-server-match-lifecycle-http-handler.test.ts`: PostgreSQL lifecycle/lease integration coverage and private HTTP authentication, payload, replay and failure tests.
- `src/dedicated-server-lifecycle-agent.ts`: reusable HTTPS heartbeat and match-lease client with serialized lifecycle events and a control-plane watchdog. It requires a real host adapter; it is not yet wired into the UE 5.8 Linux Dedicated Server.
- `migrations/030_trusted_match_lifecycle_start_and_lease.sql` and `031_trusted_match_completion_and_allocation_release.sql`, plus `docs/architecture/048-trusted-match-start-and-lease-renewal.md`: in-progress/completed states, monotonic lifecycle sequence, rolling lease, outcome persistence and atomic allocation-release contract.
- `migrations/029_matchmaking_match_formation.sql`: formed match records, immutable ten-player roster, allocation lease/retry state and assigned server.
- `npm run worker:matchmaking`: starts the matchmaking worker after build; see `docs/architecture/046-mutation-wars-match-formation-and-allocation.md` for exact policy and environment.
- `src/postgres-match-allocation-store.ts`: PostgreSQL adapter for trusted matchmaking allocation writes and active-allocation lookup, including fresh Dedicated Server heartbeat checks. Its writes atomically lock account/server state, transition ready servers to allocated, bind the server to one match, and enforce a conservative player-capacity ceiling. Its `allocateMatch` method selects one ready server by region/build and commits the complete pre-formed player roster atomically. Exact retries return the original assignment only when roster, request IDs, expiry and server health still match.
- `src/oidc-id-token-verifier.ts` and `src/oidc-id-token-verifier.test.ts`: fixed-JWKS Apple ES256 / Google RS256 ID-token verification with issuer, audience, time, subject and challenge-nonce validation; tests use local ephemeral EC/RSA keys.
- `src/mobile-auth-service.ts` and `src/mobile-auth-http-handler.ts`: Apple/Google first-login flow with server-issued one-use nonce challenges, replay-safe verification, canonical PSZ account creation/resolution, and opaque PSZ session issuance for native clients or Secure HttpOnly cookies for browsers.
- `src/postgres-mobile-auth-challenge-store.ts`: PostgreSQL challenge persistence, expiry, atomic one-use consumption and bounded cleanup.
- `src/postgres-oidc-account-store.ts`: atomic canonical-account creation/resolution for verified Apple/Google provider subjects.
- `src/mobile-auth-service.test.ts` and `src/mobile-auth-http-handler.test.ts`: challenge lifecycle, replay prevention, Apple hashed nonce / Google raw nonce semantics, provider failure, native/browser session transport and HTTP security tests.
- `migrations/019_mobile_auth_challenges.sql`: five-minute, provider-bound Apple/Google login challenges with one-time consumption.
- `migrations/020_account_identity_unlinking.sql`: provider-bound one-use unlink challenges and audited `unlinked` events.
- `migrations/018_mobile_identity_providers.sql`: expands the account-identity, challenge and audit provider constraints for Apple and Google without broadening match-admission proof providers.
- `src/postgres-api-runtime.ts`: composes optional orchestrator lifecycle control alongside private reservation issuance and Dedicated Server redemption with HMAC service authentication, Steam ticket verification, optional Apple/Google account-link verifiers, canonical account lookup, live allocation lookup, ES256 signing/verification, encrypted token persistence, and replay-safe PostgreSQL nonce storage.
- `migrations/004_match_allocations.sql`: authoritative allocation state with unique request IDs and one active allocation per account.
- `migrations/028_matchmaking_tickets.sql`: durable matchmaking queue tickets, per-account active-ticket uniqueness, queue/expiry indexes and matchmaking rate-limit action.
- `docs/architecture/045-matchmaking-ticket-intake.md`: exact session/CSRF/Bearer contract, response semantics, idempotency, expiry and cancellation.
- `docs/architecture/046-mutation-wars-match-formation-and-allocation.md`: fixed Mutation Wars 5v5 formation policy, durable allocation handoff, retry/lease recovery and remaining limits.
- `migrations/005_account_platform_identities.sql`: original canonical account-to-provider identity table; migration 018 later extends this shared table for Apple/Google account-login identities.
- `src/postgres-match-allocation-store.test.ts`: PostgreSQL integration tests for allocation creation, conflicts, active lookup, and expiry.
- `docs/architecture/008-trusted-player-and-match-resolution.md`: original trusted identity/admission contract; player-facing grants now support linked Steam/Apple/Google/EOS identities, while the separate private service-to-service proof resolver remains limited to its configured Steam/EOS verifiers.
- `docs/architecture/007-authenticated-reservation-issue-gateway.md`: private reservation route, signed service request, Steam proof verification, and deployment boundaries.
- `docs/architecture/027-reservation-issuance-runtime-integration.md`: runtime wiring, required deployment secrets, exact request contract, and remaining Dedicated Server redemption work.
- `docs/architecture/028-dedicated-server-admission-redemption.md`: per-server HMAC identities, server-bound grant verification, one-time PostgreSQL consumption, and deployment requirements.
- `docs/architecture/029-atomic-server-bound-player-allocation.md` and `030-internal-match-allocation-endpoint.md`: atomic server selection, complete-roster allocation, idempotent retries, and private matchmaker route.
- `docs/architecture/031-dedicated-server-heartbeat-http-adapter.md` and `032-dedicated-server-orchestrator-control-plane.md`: authenticated heartbeat, isolated orchestrator control, stale reconciliation, draining, guarded termination, and provider-integration boundaries.
- `src/service-request-auth.ts`: HMAC-SHA-256 backend request signer/authenticator with timestamp checks, per-principal permissions, constant-time signature comparison, and nonce replay protection.
- `src/postgres-service-request-nonce-store.ts`: shared PostgreSQL atomic nonce store for replay protection across backend instances.
- `migrations/003_service_request_nonces.sql`: replay-protection nonce table.
- `migrations/004_match_allocations.sql`: trusted match-allocation table; apply after migrations 001–003 in the documented deployment sequence.
- `src/service-request-auth.test.ts`: request signature, body/method/path tampering, timestamp, authorization, replay, and fail-closed tests.
- `docs/architecture/006-service-to-service-authentication.md`: service authentication protocol, key rotation, replay protection, integration order, and limitations.
- `migrations/001_admission_store.sql`: initial PostgreSQL schema for reservations and consumed grants.
- `migrations/002_reservation_allocation_request.sql`: unique idempotency key for trusted allocation requests.
- `src/reservation-issuer.test.ts`: issuance binding, duplicate allocation, signer failure, and malformed allocation tests.
- `docs/architecture/005-reservation-issuance.md`: reservation issuance flow, trust boundary, migration order, and limitations.
- `src/postgres-admission-store.test.ts`: real PostgreSQL integration tests for cross-client admission concurrency, service-request nonce uniqueness/expiry, replay rollback, identity mismatch, and expiry.
- `docs/architecture/004-postgres-admission-store.md`: PostgreSQL schema, transaction flow, CI test scope, and deployment limitations.
- `src/jose-admission.ts`: ES256 JWT admission-grant signing and verification adapter using a configured private/public key pair.
- `src/directory.ts`: validation of normalized records and browser filtering/sorting.
- `src/directory.test.ts`: unit tests for record validation and directory filters.
- `src/jose-admission.test.ts`: cryptographic sign/verify, wrong-key, protected-type, audience, and issuer/lifetime tests using ephemeral test keys.
- `docs/architecture/002-admission-backend-contract.md`: admission trust boundaries and atomic store contract.
- `docs/architecture/003-jose-admission-grants.md`: JOSE profile, key format, algorithm, and remaining security work.
- `.github/workflows/ci.yml`: automated TypeScript and unit tests, including integration tests against a disposable PostgreSQL 19 service.

## Security rules

- The Steam Publisher Web API key is a backend secret only.
- Never put the Publisher API key in a game client, mobile app, repository, or public configuration.
- The Steam API endpoint is fixed in the adapter; callers cannot provide an arbitrary URL.
- Do not return raw Steam upstream payloads to clients.
- Validate and normalize all upstream data before it enters the public directory response.

## Development

Requires Node.js 22 or newer.

```sh
npm ci
npm run typecheck
npm test
```

## API deployment template

- `ops/systemd/psz-api.service` and `ops/systemd/api.env.example`: hardened Linux systemd unit and placeholder-only environment example for the main API.
- `docs/architecture/049-api-linux-systemd-deployment.md`: API host layout, reverse-proxy/TLS boundary, systemd credentials, database migration separation, installation and operational limitations.
- `src/server-config.ts`: reads configured secrets from systemd's `CREDENTIALS_DIRECTORY` or an explicit absolute `*_FILE` path, rejecting duplicate sources.
- `scripts/verify-provider-worker-deployment.mjs`: static checks for both API and provider-worker service templates; executed by the existing `npm run verify:deployment` CI step.

The API template binds to loopback and expects TLS termination at a separately managed reverse proxy. It uses a separate release root from the provider worker. No API release-switch script is supplied or tested; do not use the provider-worker switch script for the API.

## Provider worker deployment template

- `ops/systemd/psz-provider-worker.service` and `ops/systemd/provider-worker.env.example`: hardened Linux systemd service template and non-secret configuration example for the separate provider-operation worker.
- `docs/architecture/035-provider-worker-linux-systemd-deployment.md`: release prerequisites, installation layout, secret handling, service operations, rollback and explicit deployment limitations.
- `ops/systemd/psz-expired-match-recovery-worker.service` and `ops/systemd/expired-match-recovery-worker.env.example`: hardened systemd template and placeholder-only configuration for the separate fenced expired-match recovery worker.
- `scripts/switch-expired-match-recovery-worker-release.sh`: guarded immutable-release activation with atomic symlink switch, service health check and rollback; see `docs/architecture/057-fenced-expired-match-recovery-worker-operations.md` for migration prerequisites, runtime limits, rollout and monitoring.
- `docs/architecture/057-fenced-expired-match-recovery-worker-operations.md`: operator procedure and explicit boundaries for the continuous sharded recovery worker; it is a template, not a production deployment.
- `scripts/switch-provider-worker-release.sh`: guarded immutable-release activation, serialized atomic symlink switch, service activation check and best-effort rollback; see architecture document 035.
- `scripts/verify-provider-worker-deployment.mjs` and `npm run verify:deployment`: static checks for the systemd unit and placeholder-only environment example; also executed by GitHub Actions.
- `docs/architecture/034-provider-operation-worker-process.md`: worker runtime, provider adapter contract, queue behavior and DB-backed liveness registry.
- `docs/architecture/036-cross-platform-identity-and-mobile-login.md`: current backend provider status, Apple/Google configuration gates, remaining mobile SDK/device work and Steam OpenID limitations.
- `docs/architecture/037-proposed-mobile-sign-in-and-account-linking.md`: proposed (not product-approved) Steam PC + Apple iOS + Google Android account strategy, with completed backend work and remaining release gates.
- `docs/architecture/038-mobile-oidc-verification-and-account-linking.md`: Apple ES256 / Google RS256 verification, nonce rules, one-time login challenges, first-login account creation, account linking and runtime configuration limitations.
- `docs/architecture/039-native-mobile-auth-and-identity-link-client-contract.md`: exact iOS/Android native login, Steam/Apple/Google account link/unlink API, token handling, UE integration boundaries and device/store release gates.
- `docs/architecture/040-ue58-provider-neutral-auth-client.md`: UE 5.8 provider-neutral C++ client boundary, exact HTTP contract, nonce rules, secure storage requirements and implementation status.
- `docs/architecture/041-ue-cross-platform-psz-auth-architecture.md`: earlier UE cross-platform auth blueprint, retained as historical design context.
- `docs/architecture/043-cross-platform-account-deletion-release-contract.md`: Apple/Google store requirements, in-app/external deletion entry points, data-removal workflow and release gates.
- `docs/architecture/044-postgres-account-data-inventory-and-deletion-matrix.md`: verified PostgreSQL account-data tables, foreign-key dependencies, current cleanup behavior and unresolved retention/deletion decisions.
- `docs/architecture/042-pre-release-readiness-gates.md`: current implementation, deployment, legal, data-retention and account-deletion release gates; distinguishes tested repository code from production-ready services.
- `ue-client-reference/`: transfer-ready C++ HTTP client and coordinator for login, identity linking/listing/unlink, plus native-provider/credential-vault interfaces. Reference source only; not compiled by Unreal Build Tool or device-tested.

The systemd files are templates only. No host, provider adapter, provider credentials or production database has been configured. Do not enable the service until those prerequisites are supplied and reviewed.

## Important integration limitation

Valve's public `GetServerList` reference documents the endpoint and request parameters (`key`, `filter`, `limit`), but does not define a complete response JSON schema. Therefore the current Steam adapter returns `unknown`; it intentionally does not guess upstream field names.

Before implementing the Steam-to-`PSServer` mapper, capture and review a real, authorized response fixture from the project's Steam application and dedicated server. Then add fixture-based tests for the exact observed response. The refresh service is already structured to accept that future normalizer as an injected function; it does not guess Valve field names. The refresh loop is also provider-neutral: it can run a supplied refresh operation immediately, then on a configurable interval, and backs off after failures. A hosting process must explicitly start the loop and pass an AbortSignal for shutdown. The current loop does not make a Steam request by itself, and it is not deployed or running as a hosted worker.

## Verification status

Files committed to GitHub are not equivalent to a successful local build. Type-checking and tests must pass in GitHub Actions or another Node.js environment before the code is marked verified. The file-backed store provides durable local-volume persistence for self-hosted deployments. It is not suitable for ephemeral/serverless filesystems unless a persistent volume is mounted. The PostgreSQL admission adapter is tested against a disposable PostgreSQL 19 CI database; no production database host or credentials have been configured.
