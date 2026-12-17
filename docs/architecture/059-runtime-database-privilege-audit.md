# Runtime PostgreSQL privilege audit

## Scope and evidence

Audited the PostgreSQL query paths wired by the API and the six checked-in worker entry points at the PR head where this document was added. This is a source-code privilege inventory, not evidence about the permissions of any live database.

The branch now includes `ops/postgres/runtime-roles.sql`, which defines eight `NOLOGIN` runtime group roles and explicit table-level grants, plus a separate `psz_migrator` identity. `scripts/verify-postgres-runtime-roles.mjs` checks actual login connections, exact table privileges, role memberships, and negative DDL/ownership probes. This is a tested baseline policy, not evidence that production roles have been provisioned.

The API currently constructs its stores from one shared `Pool`. Its database identity must cover every API route and the internal server-control routes wired in `postgres-api-runtime.ts`. Maintenance is a separate CLI process and must not reuse the API or worker role.

## Runtime identities

Use distinct PostgreSQL login identities (or login roles inheriting from corresponding `NOLOGIN` group roles) for:

- API
- matchmaking worker
- provider-operation worker
- provisioning worker
- server-registration worker
- process-bootstrap worker
- inventory command worker
- maintenance CLI

Use a separate schema-owner/migration identity for `npm run migrate -- up`. Never give schema ownership or DDL rights to runtime identities. The current migration CLI reads `DATABASE_URL` directly and applies DDL, so deployment must provide a separate migration credential explicitly; the checked-in runtime systemd units do not constitute that migration identity.

## Audited table-level access matrix

The following is the minimum table-level DML surface implied by the currently wired code paths. `R` = SELECT, `I` = INSERT, `U` = UPDATE, `D` = DELETE. The executable baseline is in `ops/postgres/runtime-roles.sql`. The matrix remains table-level: column-level restrictions and every production query path still require review.

### API

| Table | DML | Reason |
|---|---|---|
| accounts | I + SELECT(account_id) | Steam and OIDC account creation; resolution uses platform identity rows |
| account_platform_identities | R, I, D | Identity lookup/link/unlink; per-account advisory locks serialize identity mutations, DELETE obtains its normal row lock, and the Steam-inventory trigger checks ownership under a separate SECURITY DEFINER account-row lock |
| account_identity_link_challenges | R, I, U, D | Link challenge lifecycle and stale-challenge cleanup |
| account_identity_unlink_challenges | R, I, U, D | Unlink challenge lifecycle and stale-challenge cleanup |
| account_identity_audit_events | I | Identity-link audit |
| account_sessions | R, I, U, D | Session lifecycle and expired-session cleanup |
| account_session_tokens | R, I, U | Session-token rotation/replay state |
| account_link_rate_limit_buckets | R, I, U | Account-link rate limiter upsert |
| session_rate_limit_buckets | R, I, U | Session rate limiter upsert |
| steam_auth_rate_limit_buckets | R, I, U | Steam/mobile-auth rate limiter upsert |
| mobile_auth_challenges | R, I, U, D | Mobile identity challenge lifecycle and expiry cleanup |
| service_request_nonces | R, I, U | Signed internal-request replay protection upsert |
| server_instances | Column-scoped R, I, U | API routes use SELECT on 16 of 17 columns, INSERT on 11 explicit registration fields, and UPDATE on 9 lifecycle/heartbeat fields; no API DELETE |
| match_allocations | Column-scoped R, I, U | Internal match-allocation endpoint, active player allocation lookup, admission validation, and server lifecycle checks; API SELECT covers the eight used columns, INSERT the six explicitly supplied columns, and UPDATE only `status` and `expires_at` |
| admission_reservations | R, I, U | Admission reservation lifecycle |
| consumed_admission_grants | I | One-time grant consumption |
| matchmaking_tickets | R, I, U | Ticket API |
| matchmaking_matches | R, U | Match lifecycle and server-state checks |
| matchmaking_match_players | R | Roster validation |
| matchmaking_match_results | R, I | Authoritative match completion result and idempotent completion check |
| provider_operations | R, I, U | Server termination queue and audited manual retry |
| provider_operation_admin_audit | I | Termination retry audit |
| provider_worker_instances | R | Worker liveness summary |
| provider_provisioning_operations | R, U | Provisioning status and audited manual retry |
| provider_provisioning_admin_audit | I | Provisioning retry audit |
| server_process_bootstrap_operations | R | Managed-process readiness/heartbeat gating |

The API role does not need the cleanup-only DELETE operations listed for maintenance. It also does not need to create provisioning operations; that write path belongs to the matchmaking capacity planner.

### Matchmaking worker

| Table | DML | Reason |
|---|---|---|
| matchmaking_tickets | R, U | Queue selection, expiry and state transition |
| matchmaking_matches | R, I, U | Match formation, leases and allocation state |
| matchmaking_match_players | R, I | Roster creation and reads |
| match_allocations | R, I, U | Server allocation |
| server_instances | Column-scoped R, U | Capacity planning, server selection, allocation and match cleanup use nine read columns and two update columns |
| provider_provisioning_operations | R, I | Capacity accounting and durable provisioning intent |

### Provider-operation worker

| Table | DML | Reason |
|---|---|---|
| provider_operations | R, U | Claim, complete, retry and dead-letter state |
| provider_worker_instances | R, I, U | Worker start (INSERT RETURNING), heartbeat and stop |

### Provisioning worker

| Table | DML | Reason |
|---|---|---|
| provider_provisioning_operations | R, U | Claim, lease, phase, retry and completion |
| server_registration_outbox | Column-scoped R, I; no U | Enqueue/deduplicate registration. SELECT is limited to request identity, provider identity, launch parameters and status. INSERT is limited to request identity, provider identity, launch parameters, encrypted heartbeat/admission credentials, and the admission digest. The provisioning worker cannot update any outbox column and cannot read either ciphertext column. |

### Server-registration worker

| Table | DML | Reason |
|---|---|---|
| server_registration_outbox | Column-scoped R, U | Claim/retry/complete/fail leases and deliver the two credentials required by the registration API. SELECT and UPDATE are restricted to queue, lease, registration metadata and credential columns; no table-wide SELECT/UPDATE. |
| provider_worker_instances | I, U | Worker start, heartbeat and stop |

### Process-bootstrap worker

| Table | DML | Reason |
|---|---|---|
| server_process_bootstrap_operations | R, I, U | Enqueue, claim and advance bootstrap state |
| provider_provisioning_operations | R | Find eligible provisioning operations |
| server_registration_outbox | Column-scoped R | Read only registration identity/status, provider/server identity and the two encrypted credentials required for the active process generation; launch metadata and retry/lease columns are not readable. |
| server_instances | Column-scoped R | Verify registered process identity/readiness using four required columns |

### Inventory command worker

| Table / function | DML / privilege | Reason |
|---|---|---|
| service_request_nonces | SELECT(principal_id, nonce, expires_at), INSERT(principal_id, nonce, expires_at), UPDATE(expires_at) | Signed internal-command authentication and nonce replay protection |
| player_inventory_items | INSERT(item_instance_id, account_id, cosmetic_id, origin, grant_idempotency_key) | Create PSZ-authoritative grants; authority and lifecycle fields remain database-defaulted |
| player_inventory_events | INSERT(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, to_state, item_version) | Append the immutable initial grant event |
| player_inventory_operations | SELECT(idempotency_key, request_payload, result_item_instance_id), INSERT(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, actor_id, reason_code) | Idempotency lookup and immutable operation result |
| psz_inventory_lock_active_cosmetic_definition(TEXT) | EXECUTE | SECURITY DEFINER helper locks and validates an active catalog definition without granting catalog SELECT/UPDATE |

The inventory worker cannot read owned-item projections, mutate existing items, revoke items, import Steam-owned inventory, or select cosmetic catalog rows directly. Its systemd unit uses `/etc/plague-strike/credentials/inventory-worker/DATABASE_URL`.

### Maintenance CLI

| Table | DML | Reason |
|---|---|---|
| service_request_nonces | D | Expired nonce cleanup |
| steam_auth_rate_limit_buckets | D | Expired rate-limit cleanup |
| session_rate_limit_buckets | D | Expired rate-limit cleanup |
| account_link_rate_limit_buckets | D | Expired rate-limit cleanup |
| account_identity_link_challenges | D | Expired challenge cleanup |
| account_identity_unlink_challenges | D | Expired challenge cleanup |
| mobile_auth_challenges | D | Expired challenge cleanup |
| account_sessions | D | Expired/revoked session cleanup |
| server_instances | Column-scoped R, U | Stale-server scan reads five columns; expired-match recovery reads server identity/generation; updates only status and updated timestamp |
| matchmaking_matches | R, U | Expired match-lease recovery |
| matchmaking_match_players | R | Recovery consistency checks |
| matchmaking_tickets | R, U | Expire tickets belonging to recovered matches |
| match_allocations | R, U | Expire allocations belonging to recovered matches |
| admission_reservations | R, U | Expire/revoke affected reservations |
| expired_match_recovery_cursor | R, U | Bounded recovery scan cursor |

The maintenance role has only `SELECT` and `DELETE` on the eight cleanup tables. Bounded cleanup batches use a per-task `pg_try_advisory_xact_lock` and `DELETE`'s own row locks rather than `SELECT FOR UPDATE`; concurrent maintenance invocations skip a task whose advisory lock is held. This avoids granting `UPDATE` on retained authentication, session, nonce, and rate-limit rows solely for candidate locking. The CI role test holds a task lock from a separate maintenance connection, verifies that cleanup skips an expired row while locked, releases the lock, and verifies that cleanup then deletes the row.

## Runtime login roles and systemd credential binding

The SQL policy also revokes existing `PUBLIC` access to objects in `public` and clears default grants for future tables, sequences, and functions created by `psz_migrator`. CI creates new migration-owned probe objects after applying the policy and verifies that runtime logins receive no inherited table, sequence, or function privileges. The SQL file creates capability/group roles only; production login identities and passwords must be provisioned separately. Create one LOGIN role per process, with a unique secret generated and stored by the deployment secret manager. Example for the API (repeat the same pattern for each mapping below):

```sql
CREATE ROLE psz_api_login
  LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD '<unique-secret-from-secret-manager>';
GRANT psz_runtime_api TO psz_api_login;
```

| Process | LOGIN role | Group role | systemd `DATABASE_URL` credential |
|---|---|---|---|
| API | `psz_api_login` | `psz_runtime_api` | `/etc/plague-strike/credentials/DATABASE_URL` |
| Matchmaking | `psz_matchmaking_login` | `psz_runtime_matchmaking_worker` | `/etc/plague-strike/credentials/matchmaking-worker/DATABASE_URL` |
| Provider-operation worker | `psz_provider_operation_login` | `psz_runtime_provider_operation_worker` | `/etc/plague-strike/credentials/provider-worker/DATABASE_URL` |
| Provider-provisioning worker | `psz_provisioning_login` | `psz_runtime_provisioning_worker` | `/etc/plague-strike/credentials/provisioning-worker/DATABASE_URL` |
| Server-registration worker | `psz_server_registration_login` | `psz_runtime_server_registration_worker` | `/etc/plague-strike/credentials/server-registration-worker/DATABASE_URL` |
| Process-bootstrap worker | `psz_process_bootstrap_login` | `psz_runtime_process_bootstrap_worker` | `/etc/plague-strike/credentials/server-process-bootstrap-worker/DATABASE_URL` |
| Inventory command worker | `psz_inventory_login` | `psz_runtime_inventory_worker` | `/etc/plague-strike/credentials/inventory-worker/DATABASE_URL` |
| Maintenance CLI | `psz_maintenance_login` | `psz_runtime_maintenance` | Separate maintenance-only credential; no systemd unit/path is defined yet |

The `psz_migrator` LOGIN role is reserved for the deployment/migration job. Do not place its `DATABASE_URL` in any application or worker unit. Do not reuse the PostgreSQL CI bootstrap/superuser identity for runtime services. Each login must be a member of exactly its one corresponding runtime group; do not grant direct table privileges or membership in unrelated roles. Each process credential must contain a connection URL authenticated as its own LOGIN role.

## Migration identity and non-table privileges

The migration runner:

- creates and reads `public.schema_migrations`;
- takes/releases a PostgreSQL advisory lock;
- executes ordered SQL migrations transactionally;
- creates/alters tables and indexes, adds constraints and foreign keys.

The migration identity therefore needs the DDL/ownership rights required by the actual migration set in the target schema. The inspected migrations do not establish that a superuser is required; do not grant superuser merely to make migrations work. The migration identity and ownership model must be validated on a disposable PostgreSQL 19 database.

The runtime SQL uses PostgreSQL advisory-lock functions. No application-defined SQL functions or explicit `nextval`/`setval` calls were found in the audited query paths. Identity-column inserts in audit tables must be tested under the proposed runtime roles.

## Important architectural constraints

1. API is currently one process and one shared pool. A single API role necessarily spans its wired route domains. Further isolation between public player routes and privileged orchestrator routes requires separate pools/credentials and explicit store wiring; table grants alone cannot distinguish which API route issued a query.
2. Maintenance is a separate CLI and should receive its own role with only its bounded cleanup/recovery rights.
3. Worker roles must not own tables and must not inherit from a broad API or migration role.
4. Do not use `GRANT ALL`, schema-wide DML grants, or a shared runtime login as a shortcut.
5. Foreign-key checks and identity columns can expose privilege assumptions not obvious from the application query text. Validate them with real role logins, not only `SET ROLE` in a superuser-owned session.
6. The matrix is a baseline for executable role tests. It is not evidence that production roles have been created or that any live database is restricted.

## API server-instance column boundary

The API's shared PostgreSQL pool uses `PostgresDedicatedServerRegistry` for trusted registration, credential rotation, process-credential authentication, heartbeat, drain, termination and stale-server transitions. The same pool also serves allocation and admission stores plus the match-lifecycle store. Their SQL reads the server identity/provider metadata, region/build/capacity, current player count, status, heartbeat sequence/timestamp/token digest, process generation, admission credential digest, creation/update timestamps and registration request ID. No API query reads `admission_credential_issued_at`; that field is written when registering or rotating a process credential. Registration inserts eleven explicit fields; lifecycle/heartbeat operations update only status, heartbeat sequence/timestamp/token digest, updated timestamp, current player count, process generation, admission credential digest and credential-issued timestamp. No API path deletes server-instance rows.

The API's table-level `SELECT, INSERT, UPDATE` grant has been removed. Column grants now allow SELECT on the sixteen fields actually read, INSERT on the eleven fields explicitly supplied by registration, and UPDATE on the nine fields changed by registry/lifecycle operations. The matchmaking worker has a separate column-scoped grant, maintenance retains its recovery grants, and the process-bootstrap worker has a separate column-scoped SELECT grant on `server_instance_id`, `status`, `last_heartbeat_at` and `process_generation`; these are the only server-instance fields referenced by its enqueue and ready-transition queries. The runtime-role verifier checks SELECT/INSERT/UPDATE/DELETE on every server-instance column for each runtime login and enforces each role's exact allow-list.

## Provider worker liveness-registry column boundary

The API health summary reads only `last_seen_at` and `stopped_at` from `provider_worker_instances`; its former table-wide SELECT is revoked. The provider-operation and server-registration workers use the shared registry only to create their own process row, heartbeat it and mark it stopped. Their SELECT is limited to `worker_id` for the INSERT ... RETURNING check, INSERT to the six columns explicitly written by `start()`, and UPDATE to `last_seen_at`, `stopped_at`, `health_status` and `last_error_code`. They cannot read other workers' health/error metadata or modify `worker_id` / `started_at`. DELETE is not granted.

The verifier checks every column and SELECT/INSERT/UPDATE/DELETE for the API, provider-operation worker, registration worker and all other CI runtime identities. The worker roles have no table-level privileges on this registry.

## Provider-operation worker provider-operation column boundary

`psz_runtime_provider_operation_worker` consumes the durable termination outbox through `PostgresProviderOperationStore`. The worker claims due or expired-lease rows, acknowledges a current lease, records a bounded failure/retry state and reads aggregate queue health. It does not create operations, manually requeue dead letters, or alter immutable operation identity.

The broad table-level SELECT/UPDATE grant has been removed for this worker. Its SELECT columns are limited to `operation_id`, `server_instance_id`, `provider_server_id`, `operation_type`, `status`, `attempts`, `available_at`, `locked_by`, `locked_until`, `created_at` and `failure_attempts`. UPDATE is limited to `status`, `attempts`, `available_at`, `worker_id`, `locked_by`, `locked_until`, `last_error_code`, `updated_at`, `completed_at` and `failure_attempts`. INSERT and DELETE are not granted. In particular, the worker cannot change `operation_id`, server/provider identity, operation type, `manual_retry_count`, or create/delete queue rows.

The orchestrator API retains its separately required table-level SELECT/INSERT/UPDATE access for enqueue, status inspection and operator retry. `provider_operation_admin_audit` remains API-insert-only for the API runtime; the provider worker does not receive operator-retry or audit privileges. The runtime-role verifier checks every `provider_operations` column for SELECT/INSERT/UPDATE/DELETE, including the API's intended table-level access and the worker's exact column allow-list.

## Server-registration worker server-instance column boundary

`psz_runtime_server_registration_worker` invokes `PostgresDedicatedServerRegistry.provision()` after claiming and decrypting one durable registration-outbox row. The registry inserts a new `server_instances` row and uses `INSERT ... RETURNING server_instance_id`; on an idempotent conflict it reads the existing registration identity, provisioned metadata, credential digests, generation and status under `FOR UPDATE` before deciding whether to replay or reject the request.

The registration worker therefore receives SELECT only on `server_instance_id`, `provider_server_id`, `region`, `build_id`, `game_port`, `max_players`, `heartbeat_token_hash`, `admission_credential_hash`, `process_generation`, `status` and `registration_request_id`. INSERT is limited to the eleven columns explicitly populated by `provision()`. UPDATE is limited to `updated_at`, solely because PostgreSQL requires UPDATE privilege on at least one column for the idempotent `SELECT ... FOR UPDATE` path; the registry does not update `server_instances` during registration. No DELETE is granted. `psz_runtime_provider_operation_worker` receives no `server_instances` privileges because its termination worker operates through `provider_operations` and `provider_worker_instances`; server identity is carried as an operation field rather than read from the server table.

## Maintenance server-instance column boundary

The maintenance command runs two independent server-instance operations. `PostgresDedicatedServerRegistry.markStale()` scans `server_instance_id`, `status`, `last_heartbeat_at` and `created_at`, then marks selected rows offline and updates `updated_at`. `PostgresExpiredMatchLeaseRecoveryStore` locks the assigned server row and reads `server_instance_id` and `process_generation`; on a consistent expired match it marks the server offline and updates `updated_at`. Both paths use row-locking queries, so the maintenance role retains UPDATE on the two columns it actually changes; this also satisfies PostgreSQL's UPDATE privilege requirement for `SELECT ... FOR UPDATE`.

The maintenance role's former table-level `SELECT, UPDATE` grant has been removed. Its column grants are SELECT on `server_instance_id`, `status`, `last_heartbeat_at`, `created_at` and `process_generation`, and UPDATE on `status` and `updated_at`. It receives no INSERT or DELETE privilege on `server_instances`. The runtime-role verifier checks this exact maintenance allow-list alongside the API, matchmaking and process-bootstrap boundaries.

## Matchmaking worker server-instance column boundary

The matchmaking worker shares `PostgresMatchAllocationStore` with the API and also runs `PostgresMatchmakingMatchStore` and the optional `PostgresCapacityPlanner`. Across those call paths it reads server identity/provider identity, region/build, capacity, current player count, status, heartbeat timestamp and process generation. It updates only server status and `updated_at` while allocating or releasing capacity. It does not insert or delete server-instance rows.

The matchmaking worker's former table-level `SELECT, UPDATE` grant has been removed. It now receives column-level SELECT on `server_instance_id`, `provider_server_id`, `region`, `build_id`, `max_players`, `current_players`, `status`, `last_heartbeat_at` and `process_generation`, plus UPDATE only on `status` and `updated_at`. The latter UPDATE grant also satisfies PostgreSQL's privilege requirement for the worker's row-locking SELECT queries. The runtime-role verifier checks every server-instance column and requires this exact matchmaking allow-list; its existing restricted-login path continues to exercise match formation, allocation and completion.

## API match-allocation column boundary

The API's shared pool wires `PostgresMatchAllocationStore` to the authenticated internal match-allocation endpoint and player allocation lookup. The allocation endpoint reads allocation identity, account/match/server binding, process generation, status, expiry and creation ordering; it inserts the six explicitly supplied allocation fields and expires prior rows by updating `status`; the match-lifecycle renewal path extends `expires_at` for the complete active roster. `PostgresAdmissionStore` reads the allocation request/account/match/server/process-generation/status/expiry fields to validate reservation issuance. `PostgresDedicatedServerRegistry` counts live allocations and expires elapsed rows during heartbeat recovery and server termination. Across these API paths, the table's eight columns are read, six are inserted, only `status` and `expires_at` are updated, and no API path deletes allocation rows.

The API's table-level `SELECT, INSERT, UPDATE` grant has been removed. It now receives column-level SELECT on all eight used columns (including `created_at` for active-allocation ordering), INSERT on the six fields supplied by the allocator (leaving `status` and `created_at` defaults database-controlled), and UPDATE only on `status` and `expires_at` (the latter is required for the authenticated match-lifecycle lease-renewal operation). The matchmaking worker and maintenance role retain their separately reviewed table-level grants. The runtime-role verifier checks SELECT/INSERT/UPDATE/DELETE on every allocation column for each runtime login and expects the API's exact column allow-list.

## API admission-reservation column boundary

The API's `PostgresAdmissionStore` issues and redeems reservations. Its SQL reads reservation identity, account/match/server binding, process generation, expiry/status, issuance fingerprint and protected grant envelope; it inserts the explicit reservation fields and consumes a reservation by updating only `status`, `consumed_at` and `protected_grant_token`. The dedicated-server registry also counts active reservations by server, status and expiry. The API does not need table-wide INSERT/UPDATE/SELECT on this table, and it does not read `created_at` or write any other column.

The API's table-level grant has been revoked and replaced with explicit column grants: SELECT on the fields used by issuance, replay and server-lifecycle checks; INSERT on the nine fields supplied by reservation issuance; UPDATE only on the three fields changed during redemption. The separate maintenance role retains its existing table-level SELECT/UPDATE access for bounded expiry/recovery work. The runtime-role verifier checks every reservation column for SELECT/INSERT/UPDATE/DELETE against this exact API allow-list. The existing API-role integration path exercises reservation creation, idempotent reuse and one-time grant redemption.

## API registration-outbox read access removal

The API runtime and dedicated-server control HTTP handler do not use `PostgresServerRegistrationStore` or query `server_registration_outbox`. Registration enqueue/claim/retry/completion and bootstrap secret retrieval are performed by their dedicated worker stores. The API's former table-wide SELECT grant therefore exposed registration metadata and both encrypted credential columns without a demonstrated API call path. The grant has been removed; the runtime-role verifier now expects no table or column SELECT privilege for the API login across every registration-outbox column.

## Provisioning outbox write-boundary correction

The provisioning worker only creates outbox rows through `PostgresServerRegistrationStore.enqueue()`; it does not claim, complete, retry, or otherwise update outbox rows. Its former table-wide `INSERT, UPDATE` grant was therefore broader than the call path required. The grant is now column-scoped `INSERT` for the nine explicitly supplied columns, retains its existing limited `SELECT` list for idempotent deduplication, and grants no `UPDATE` privilege. The runtime-role verifier now expects no table-level DML privilege on this table for the provisioning role, checks every outbox column's SELECT/INSERT/UPDATE boundary, and includes negative UPDATE and unapproved-column INSERT probes.

## Registration and bootstrap credential-flow audit

Audited on the repository state after commit `e7e5595924e5e71bfdf4d8ed663d6a8ff652d001`.

- The provider provisioning worker generates the heartbeat token and admission credential in `PostgresServerRegistrationStore.enqueue()`, encrypts both into `server_registration_outbox`, and persists the registration request before the registration API call.
- The registration worker currently decrypts both values in `claim()`. Its HTTP adapter sends both to `POST /internal/servers/register`.
- The API control handler validates both plaintext values. `PostgresDedicatedServerRegistry.provision()` hashes both and persists `heartbeat_token_hash` and `admission_credential_hash`. Its idempotent replay path compares both hashes and returns both original plaintext values; the HTTP adapter currently validates both values in the response.
- The process-bootstrap worker independently reads the encrypted outbox material only after registration is completed and for the exact server instance/process generation. It decrypts both values, checks the admission credential against the registry's current `admission_credential_hash`, and delivers both to the provider adapter.
- Therefore, the bootstrap handoff is already durable and independent of the registration worker: the bootstrap worker reads the original encrypted payload from the outbox. However, removing the registration worker's admission-credential plaintext access is not a safe one-line change: the current registration API contract requires that plaintext to calculate and replay-check the registry hash.

### Safe target for reducing registration-worker exposure

Do not route the raw admission credential through another worker or send it through the provisioning worker as an ad-hoc bypass. The preferred protocol change is for the registration outbox to persist the SHA-256 admission-credential digest alongside the encrypted credential. The registration worker would read the digest and heartbeat ciphertext only; the registration API would accept and validate the digest, persist/compare it for idempotent registration, and stop echoing the admission credential. The bootstrap worker would remain the only registration pipeline worker that decrypts the admission credential and would continue verifying it against the registry digest before delivery.

This is being implemented as a staged compatibility migration. Stage 1 is committed: migration 066 adds nullable `server_registration_outbox.admission_credential_hash` with a strict lowercase SHA-256 hex format check, and new enqueue operations persist the digest alongside the encrypted credential. The column remains nullable so rows created before migration 066 remain valid. A regression assertion verifies that the stored digest matches the credential recovered from ciphertext.

Stage 1 does **not** change the registration worker, registration HTTP contract, registry command, response payload, or runtime grants. The registration worker still decrypts and transmits the raw admission credential. The new digest is currently additional durable metadata, not yet the authority used by registration.

Before removing registration-worker plaintext access, a later stage must define and test the legacy-row path (bounded fallback or controlled backfill), API/registry idempotency semantics, response compatibility, bootstrap generation fencing, exact role grants, and eventual removal of legacy ciphertext access. Do not mark the migration complete or deploy the reduced privilege boundary until those stages and their regression tests are complete.

## Required verification before rollout

- Provision roles without passwords in source control; inject login credentials through the deployment secret mechanism.
- Apply role membership and grants from a separate DBA/migration procedure, with an explicit schema owner.
- Connect independently as each runtime login and run positive tests for every required code path.
- Run negative tests proving each role cannot write to unrelated tables, create/alter/drop objects, truncate tables, or assume another runtime/migration role.
- Test audit identity-column inserts, FK checks, advisory locks, and transaction paths on PostgreSQL 19.
- Add CI coverage that starts a disposable PostgreSQL instance, provisions the same role model, and runs the relevant integration suites under each runtime login.
- Keep the migration connection separate from every runtime connection.

No production database, role, password, deployment, or live permission change was performed by this audit.

## CI privilege validation

CI retains the existing superuser-backed test database for the broad integration suite. A separate disposable PostgreSQL 19 database is created for privilege validation:

1. The bootstrap account creates a temporary `psz_migrator` login with a random CI-only password.
2. All migrations are applied through the non-superuser migration connection.
3. CI applies `ops/postgres/runtime-roles.sql`.
4. `scripts/verify-postgres-runtime-roles.mjs` connects independently as eight temporary runtime login roles and checks table grants, role membership, sequence access, schema/database DDL denial, ownership denial, and selected positive operations including identity-backed audit inserts.
5. CI then runs the existing PostgreSQL 19 backup/restore verification.

The full workflow passed on commit `e2677a458e59734cad6cd75f807c238267d12dc1` (run #1292): systemd validation, type-check, production build, 361 tests, non-superuser migrations, exact runtime role-boundary probes, no-PUBLIC/no-default-grant probes for newly created tables, sequences and functions, API account/session/ticket/nonce/mobile-challenge/rate-limit operations, ten-player Mutation Wars match formation, atomic server selection and ten-player allocation, lease-fenced match completion, identity-backed audit inserts, provider resource marker and provisioning lease transitions, encrypted server-registration enqueue/claim/decrypt/complete, server-instance registration, process-bootstrap secret-delivery and start receipts, authenticated ready heartbeat, bootstrap-ready transition, provider termination enqueue/claim/fenced completion, provider-worker registry operations, maintenance cleanup/recovery operations, and disposable PostgreSQL 19 backup/restore.

**Remaining limitation:** this first CI role test validates effective privileges and selected smoke operations; it does not yet execute every production store's complete lifecycle suite under each restricted login. That is the next verification task before treating the role matrix as deployment-ready. Do not use the CI result as proof of production deployment or production database permissions.
