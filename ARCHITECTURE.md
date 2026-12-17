# Plague-Strike Server Architecture

This file is the repository-level architecture index. Detailed behavior and contracts live in the linked documents and executable code. Update this index whenever an endpoint, persistent table, migration, worker command or required environment variable is added or removed. CI is configured to validate pull requests targeting both `main` and the staged `integration/stage-2-on-stage-1` branch.

## Database platform

- Target database major version: PostgreSQL 19.
- Node.js driver: `pg` 8.23.x; exact dependency versions are locked in `package-lock.json`.
- CI verifies the PostgreSQL server major version explicitly, runs the complete backend test suite, and performs a logical backup/restore drill using PostgreSQL 19 client tools.
- A separate CI compatibility drill has verified a logical dump of the project schema on PostgreSQL 16 using PostgreSQL 19 `pg_dump` tools and restoration into PostgreSQL 19. This is a disposable test, not a production migration or production recovery guarantee.
- Production provider compatibility, managed-database availability, TLS configuration, capacity, failover and operational recovery procedures must still be verified when a hosting provider is selected.

## Service boundaries

- Public account/session, Steam/mobile authentication and player admission API: `src/postgres-api-runtime.ts`, `src/server.ts`.
- Official Dedicated Server registry and admission control plane: `src/dedicated-server-registry.ts`, `src/dedicated-server-control-http-handler.ts`.
- Player matchmaking queue intake: `src/postgres-matchmaking-ticket-store.ts`, `src/matchmaking-ticket-http-handler.ts`; authenticated route composition: `src/postgres-api-runtime.ts`. Requeue is blocked during the initial allocation window and while an `in_progress` match has an unexpired rolling lease.
- Player admission accepts an already-linked Steam, Apple, Google or EOS identity while always deriving the canonical PSZ account from the authenticated session: `src/player-admission-http-handler.ts`; contract: `docs/architecture/047-mobile-platform-match-admission.md`.
- Mutation Wars 5v5 match formation and atomic allocation worker: `src/postgres-matchmaking-match-store.ts`, `src/matchmaking-worker.ts`, `src/matchmaking-worker-main.ts`; contract: `docs/architecture/046-mutation-wars-match-formation-and-allocation.md`.
- Trusted Dedicated Server match start, rolling lease renewal, outcome persistence and atomic completion/release: `src/postgres-match-lifecycle-store.ts`, `src/dedicated-server-match-lifecycle-http-handler.ts`; contract: `docs/architecture/048-trusted-match-start-and-lease-renewal.md`.
- Expired pre-start allocation and rolling-lease recovery: `src/postgres-expired-match-lease-recovery-store.ts`, invoked by the bounded maintenance command; contract: `docs/architecture/051-expired-match-lease-recovery.md`.
- Reusable process-side heartbeat and match-lease watchdog client: `src/dedicated-server-lifecycle-agent.ts`; contract and integration boundary: `docs/architecture/050-dedicated-server-lifecycle-agent.md`.
- Provider provisioning intent/reconciliation worker: `src/postgres-provider-provisioning-store.ts`, `src/provider-provisioning-worker.ts`, `src/provider-provisioning-worker-main.ts`; contract: `docs/architecture/035-durable-provider-provisioning.md`.
- Provider lifecycle termination outbox worker: `src/provider-operation-worker-main.ts`, `src/provider-operation-worker.ts`.
- Orchestrator registration outbox and retry worker: `src/postgres-server-registration-store.ts`, `src/server-registration-worker-main.ts`, `src/server-registration-worker.ts`.
- Dedicated Server secret delivery and process bootstrap worker: `src/postgres-server-process-bootstrap-store.ts`, `src/server-process-bootstrap-worker.ts`, `src/server-process-bootstrap-worker-main.ts`; provider contract: `src/dedicated-server-process-bootstrap-provider.ts`, architecture: `docs/architecture/036-dedicated-server-process-bootstrap.md`.
- Community server directory is separate from the official Dedicated Server fleet.

## Containment hero and item-progression direction

- Product direction and implementation boundaries: `docs/architecture/054-containment-hero-progression-and-item-recipes.md`.
- This is an approved architecture direction, not a claim that hero selection, hero abilities, creep farming, XP/currency progression, item recipes or their runtime APIs are implemented.
- Containment is intended to use one shared hero roster for both 5-player teams. Any hero can be selected by either team; hero identity/type does not determine team. A hero may be picked only once across all ten players in a match. The backend must enforce this atomically if it owns the pick reservation.
- The Dedicated Server, not the Backend or client, must authoritatively simulate combat, abilities, creeps, XP, in-match currency, purchases, recipe combinations and item effects.
- The Backend is responsible for versioned catalog delivery/persistence, match-to-hero assignment persistence, trusted match lifecycle/result ingestion and idempotent summary/reward handling once the contracts are finalized.
- Item recipes must support separately purchased components, automatic combine, multi-stage upgrades and unique effects. Recipe graphs must be acyclic; component consumption and output grants must be atomic and idempotent.
- Exact hero count, stats, HP/weapon damage, creep schedule, economy, inventory size, item count, recipes and pick-phase behavior remain unresolved. Do not add guessed production defaults.
- The separate Containment rename PR must be merged and its CI verified before the runtime matchmaking worker is treated as using the canonical `containment` playlist ID.

## Containment catalog persistence

- Versioned catalog, map topology validation, match catalog assignment and match-wide unique hero picks: src/postgres-containment-catalog-store.ts, migration 055_containment_catalog_and_hero_picks.sql, contract docs/architecture/055-containment-versioned-catalog-persistence.md. This is an internal persistence component; no public HTTP route or runtime gameplay simulation is added.

## Dedicated Server control-plane endpoints

Private HMAC-authenticated routes are composed only when the orchestrator service key pair is configured:

- `POST /internal/servers/register`
- `POST /internal/servers/sweep-stale`
- `POST /internal/servers/{serverInstanceId}/drain`
- `POST /internal/servers/{serverInstanceId}/terminate`
- `POST /internal/servers/{serverInstanceId}/rotate-admission-credential`
- `POST /internal/provider-operations/summary`
- `POST /internal/provider-operations/{operationId}/retry`
- `POST /internal/provider-workers/summary`

Dedicated Server process endpoints:

- `POST /internal/servers/heartbeat`
- `POST /internal/matches/lifecycle` — Dedicated Server-authenticated match start, 120-second rolling allocation lease renewal, and terminal outcome/completion with atomic allocation release.
- Private admission grant redemption route, composed by `createDedicatedServerAdmissionHttpHandler`.

Player matchmaking ticket routes (session-authenticated):

- `POST /v1/matchmaking/tickets` — enqueue one account into a region/build/playlist queue.
- `GET /v1/matchmaking/tickets/current` — inspect the authenticated account's current ticket.
- `POST /v1/matchmaking/tickets/current/cancel` — cancel a ticket only while it is waiting.

The public player admission issuance route is `POST /v1/admission/grant`. It uses the authenticated PSZ account and an already-linked platform identity; see `docs/architecture/047-mobile-platform-match-admission.md`. The matchmaking ticket contract is specified in `docs/architecture/045-matchmaking-ticket-intake.md`.

## Persistent PostgreSQL tables

| Table | Purpose | Migration |
|---|---|---|
| `server_instances` | Official Dedicated Server identity, lifecycle, heartbeat and credential digests | 014, 022, 023, 024 |
| `match_allocations` | Match assignment and process-generation binding | See migration files defining this table and 023 |
| `admission_reservations` | One-time player admission reservations | See migration files defining this table and 023 |
| `provider_operations` | Durable provider termination outbox | 016 |
| `provider_worker_instances` | Worker liveness and health | See migration file defining this table |
| `server_registration_outbox` | Encrypted orchestrator registration requests, leases and retry state | 025 |
| `provider_provisioning_operations` | Durable provider create intents, immutable resource spec, recovery phase and registration handoff | 026 |
| `server_process_bootstrap_operations` | Non-secret process credential delivery receipts, start receipts, generation and readiness phase | 027 |
| `matchmaking_tickets` | Durable per-account queue requests, idempotency, expiry and ticket state | 028 |
| `matchmaking_matches` | Formed Mutation Wars 5v5 match state, allocation lease/retries, assigned server and trusted lifecycle sequence/completion | 029, 030, 031 |
| `matchmaking_match_players` | Immutable ten-player roster, allocation request IDs and randomized team slots | 029 |
| `matchmaking_match_results` | One terminal server-authenticated outcome per completed match | 031 |
| `game_catalog_releases` / `game_catalog_entries` | Immutable, versioned Containment content catalogs | 055 |
| `matchmaking_match_catalogs` | One published catalog release bound to a match | 055 |
| `matchmaking_match_hero_picks` | Immutable, match-wide unique hero selections | 055 |

Migration 030 adds the `in_progress` match state and rolling 120-second lease. Migration 031 adds terminal completion, one outcome record per match, cancellation of still-reserved admission grants, and atomic transition of all ten allocations to `released`. A completed match is no longer treated as an active queue assignment. A server remains allocator-owned until a subsequent fresh heartbeat confirms zero players and no active allocations or reservations.

The registration outbox stores AES-256-GCM ciphertext for the heartbeat and process admission credentials. The dedicated encryption key is not stored in PostgreSQL or source control.

## Worker commands

- `npm run worker:provider-operations` — executes provider termination outbox work.
- `npm run worker:server-registration` — retries backend registration using the stable request UUID and encrypted, caller-retained credentials.
- `npm run worker:provider-provisioning` — reconciles provider resources using an explicitly supplied trusted adapter module; no provider SDK is bundled.
- `npm run worker:server-process-bootstrap` — delivers encrypted-at-rest registration credentials through a trusted adapter, requests process start and waits for a fresh authenticated ready heartbeat.
- `npm run worker:matchmaking` — forms complete Mutation Wars 5v5 matches from compatible queue tickets and retries atomic allocation through the existing backend allocator.
- `npm run maintenance -- --dry-run` / `--apply` — stale registry maintenance.
- `npm run migrate -- plan` / `up` — explicit database migration workflow. Services and workers do not auto-migrate.

## Environment variable inventory

### API process

- Database: `DATABASE_URL`, `DATABASE_SSL`, optional `DATABASE_SSL_CA`, `PG_POOL_MAX`.
- HTTP/trusted proxy: `HOST`, `PORT`, `PUBLIC_ORIGIN`, `ALLOWED_ORIGINS`, `TRUSTED_PROXY_IPS`.
- Account/auth: `STEAM_PUBLISHER_API_KEY`, `STEAM_APP_ID`, optional `APPLE_ID_TOKEN_AUDIENCE`, optional `GOOGLE_ID_TOKEN_AUDIENCE`, `SESSION_BINDING_PEPPER`, `CSRF_SECRET`, `STEAM_RATE_LIMIT_PEPPER`, `SESSION_RATE_LIMIT_PEPPER`, `ACCOUNT_LINK_RATE_LIMIT_PEPPER`.
- Admission signing/protection: `ADMISSION_GRANT_PRIVATE_KEY_PEM`, `ADMISSION_GRANT_KEY_ID`, `ADMISSION_GRANT_ISSUER`, `ADMISSION_GRANT_AUDIENCE`, `ADMISSION_GRANT_LIFETIME_SECONDS`, `ADMISSION_PROTOCOL_VERSION`, `ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64`.
- Service authentication: `MATCHMAKER_SERVICE_KEY_ID`, `MATCHMAKER_SERVICE_SECRET`, optional pair `SERVER_ORCHESTRATOR_SERVICE_KEY_ID` and `SERVER_ORCHESTRATOR_SERVICE_SECRET`, `DEDICATED_SERVER_SERVICE_KEYS_JSON`.
- Registry: `SERVER_HEARTBEAT_MAX_AGE_SECONDS`, `SERVER_PROVISIONING_TIMEOUT_SECONDS`.

### Server registration worker

- Required shared database: `DATABASE_URL`, `DATABASE_SSL`, optional `DATABASE_SSL_CA`.
- API target and HMAC identity: `SERVER_REGISTRATION_API_ORIGIN`, `SERVER_ORCHESTRATOR_SERVICE_KEY_ID`, `SERVER_ORCHESTRATOR_SERVICE_SECRET`.
- Dedicated at-rest encryption key: `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64` (canonical Base64 encoding of exactly 32 random bytes; do not reuse another application key).
- Optional worker tuning: `SERVER_REGISTRATION_PG_POOL_MAX`, `SERVER_REGISTRATION_POLL_INTERVAL_MS`, `SERVER_REGISTRATION_BATCH_SIZE`, `SERVER_REGISTRATION_LEASE_SECONDS`, `SERVER_REGISTRATION_TIMEOUT_MS`, `SERVER_REGISTRATION_MAX_ATTEMPTS`.

### Provider provisioning worker

- Required: `DATABASE_URL`, `DATABASE_SSL`, `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`, `PROVIDER_WORKER_ADAPTER_MODULE` (absolute path to trusted adapter code).
- Optional tuning: `PROVIDER_PROVISIONING_PG_POOL_MAX`, `PROVIDER_PROVISIONING_POLL_INTERVAL_MS`, `PROVIDER_PROVISIONING_BATCH_SIZE`, `PROVIDER_PROVISIONING_LEASE_SECONDS`, `PROVIDER_PROVISIONING_TIMEOUT_MS`, `PROVIDER_PROVISIONING_MAX_ATTEMPTS`.
- The worker uses the same dedicated registration-outbox encryption key as the registration worker; key distribution remains an operator responsibility and is not configured by this repository.

### Server process bootstrap worker

- Required: `DATABASE_URL`, `DATABASE_SSL`, `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`, `SERVER_PROCESS_BOOTSTRAP_ADAPTER_MODULE` (absolute path to trusted provider adapter code).
- Optional tuning: `SERVER_PROCESS_BOOTSTRAP_PG_POOL_MAX`, `SERVER_PROCESS_BOOTSTRAP_POLL_INTERVAL_MS`, `SERVER_PROCESS_BOOTSTRAP_BATCH_SIZE`, `SERVER_PROCESS_BOOTSTRAP_LEASE_SECONDS`, `SERVER_PROCESS_BOOTSTRAP_TIMEOUT_MS`, `SERVER_PROCESS_BOOTSTRAP_MAX_ATTEMPTS`.
- The worker decrypts credentials only in memory and passes them to the trusted adapter. The bootstrap table stores only operation references and non-secret receipts.

### Matchmaking worker

- Required: `DATABASE_URL`, `DATABASE_SSL`.
- Optional: `DATABASE_SSL_CA` (only with `DATABASE_SSL=true`), `MATCHMAKING_PG_POOL_MAX`, `MATCHMAKING_HEARTBEAT_MAX_AGE_SECONDS`, `MATCHMAKING_POLL_INTERVAL_MS`, `MATCHMAKING_BATCH_SIZE`, `MATCHMAKING_LEASE_SECONDS`, `MATCHMAKING_MAX_ATTEMPTS`.
- The worker has no provider credentials or cloud adapter. It forms only Mutation Wars 5v5 matches and uses the backend's existing atomic allocation store.

### Provider termination worker

See `src/provider-operation-worker-config.ts` for its complete required and optional environment variables. It uses `DATABASE_URL`, `DATABASE_SSL`, the provider adapter module path and bounded worker tuning.

## Operational limits and unimplemented integrations

- Migration 025 and the registration worker make backend registration retries durable after the provider resource exists.
- Provider provisioning intent persistence, leased worker orchestration, resource lookup/create/inspect adapter contract, fake provider, and registration-outbox handoff are implemented in this branch. Migration 026 adds the durable intent table. No concrete provider SDK or provider account is included; the worker requires a trusted adapter module to be supplied explicitly.
- A concrete provider secret-manager adapter, paid resources, production deployment and Unreal Engine Dedicated Server launch/join remain unimplemented and require separate approval. The process bootstrap orchestration is provider-neutral and tested only with a fake adapter.
- Matchmaking ticket intake is session-authenticated, account-bound, idempotent and rate-limited. The trusted worker forms only Mutation Wars 5v5 matches from ten distinct, unexpired tickets with identical region/build; team slots are cryptographically shuffled and split 5+5. The worker hands the immutable roster to the existing atomic allocator with durable retries. No other playlist, parties, MMR/skill, latency scoring, region fallback, disconnect/reconnect lifecycle or UE travel is implemented.
- CI tests use disposable PostgreSQL and test adapters. They do not prove production provider behavior, production secret management, Unreal Engine Dedicated Server startup or player join.
