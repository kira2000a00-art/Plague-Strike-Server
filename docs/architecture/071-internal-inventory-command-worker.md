# 071 — Internal inventory command worker

## Status — proposed design only; no implementation in this PR

This document specifies a target internal worker boundary. It is not an implemented service in PR #165 or its base PR #164.

At the audited heads, the repository does not contain the inventory worker HTTP adapter, command gateway, inventory store, PostgreSQL runtime-role SQL script, systemd unit, or worker deployment templates described below. PR #165 changes SQL migrations, documentation, tests, and CI configuration; it does not add those runtime components. The presence of inventory migrations does not imply that a process can use them.

All sections below describe requirements for a future implementation and staging review. Statements about request handling, HMAC authorization, PostgreSQL permissions, credentials, systemd behavior, and CI coverage are design requirements, not claims that code or tests currently exist. Do not provision credentials, grant a runtime login, enable a service, or expose an endpoint on the basis of this document alone.

## Process boundary

- Run as the dedicated OS account `psz-inventory`, not as the API process user.
- Bind only to `127.0.0.1` or `::1`. Configuration rejects wildcard and non-loopback addresses.
- Expose exactly `POST /internal/inventory/commands`. Other methods and paths are rejected.
- Accept only `application/json`, optional UTF-8 charset, and an uncompressed body no larger than 8 KiB.
- The listener is not registered in the public API router and has no browser session, cookie, CORS, or player-facing authentication path.
- Bound request/header timeouts, header count, connection count, and PostgreSQL pool size.
- Apply server-side PostgreSQL `statement_timeout` (8 s), `lock_timeout` (2 s), `idle_in_transaction_session_timeout` (10 s), and `transaction_timeout` (20 s) on every pool connection. These are bounded configuration values; lock timeout must remain below statement timeout, and transaction timeout must exceed both statement and idle-in-transaction timeouts. Node's HTTP `requestTimeout` only bounds receipt of the request body and is not treated as a database-operation timeout.
- Require PostgreSQL 17 or newer because `transaction_timeout` was introduced in PostgreSQL 17; CI currently tests PostgreSQL 19. Older PostgreSQL majors are unsupported by this worker configuration.

## Request authentication

The caller signs the exact HTTP method, exact origin-form path, timestamp, nonce, and SHA-256 digest of the exact request bytes using the existing HMAC service-request protocol. Headers are:

- `x-psz-service-key-id`
- `x-psz-service-timestamp`
- `x-psz-service-nonce`
- `x-psz-service-signature`

Timestamp skew is limited to 30 seconds. The shared PostgreSQL nonce table atomically rejects replay across worker instances. Invalid signatures never reach inventory mutation methods. Nonce-store failures fail closed.

## Authorization currently enabled

The process loads one HMAC key, one service principal, and an explicit list of grant origins from environment/credential inputs. The gateway still requires both the HMAC permission and the explicit principal policy. The configured worker policy is always actor kind `system`, and `canRevoke` is false. Only `reward`, `case`, and `compensation` may be enabled; `purchase` is not accepted. Administrative revocation must use a separately reviewed identity/process policy and is not enabled by this worker.

The trusted caller is responsible for deciding whether the target canonical `account_id` is eligible for the grant. The HTTP request's account ID is not a player authentication claim; it is an instruction from the authenticated internal service. Do not share this HMAC key with game clients or public-facing processes.

## PostgreSQL boundary

The worker uses its own PostgreSQL pool. The inventory role has column-level SELECT/INSERT only on nonce `principal_id`, `nonce`, and `expires_at`, plus UPDATE only on `expires_at` (not the principal, nonce, or creation timestamp). Its login must inherit only `psz_runtime_inventory_worker` (plus unavoidable database CONNECT), with no membership in API, maintenance, migrator, or other runtime roles. The group role can execute the catalog activation-lock function, insert only the grant-event columns, read only idempotency key/canonical payload/result item ID from the idempotency-operation ledger, insert only the operation fields required by the grant transaction, issue PSZ-owned inventory grants, and claim HMAC nonces using column-level SELECT/INSERT only on `principal_id`, `nonce`, and `expires_at` (plus UPDATE on `expires_at`; no access to `created_at`); deferred integrity triggers use fixed-search-path SECURITY DEFINER functions, so these narrow grants do not disable database consistency checks; it cannot directly read the cosmetic catalog or event ledger. It has no SELECT or UPDATE privilege on `player_inventory_items`; grant replay uses the append-only operation ledger, and the worker cannot read player-owned item projections. It has column-level INSERT only for item ID, account ID, cosmetic ID, origin, and grant idempotency key; `ownership_authority` defaults to `psz`, and the worker cannot set provider identifiers or Steam authority. It has no UPDATE privilege on owned items, so the current worker cannot revoke or otherwise change lifecycle state through direct SQL. A database trigger additionally rejects lifecycle updates to Steam-authoritative rows for any role that might otherwise have that privilege. A future administrative revoke flow must use a separate DB role and explicitly authorized command path. It cannot delete nonce rows; expiry cleanup remains a maintenance responsibility. The role script does not create or configure a production login.

## Credentials and deployment

The systemd unit loads `DATABASE_URL` and `INVENTORY_SERVICE_SECRET` as systemd credentials. The environment file contains only non-secret values. The matching HMAC secret must be provisioned out of band to the trusted caller and worker; never commit it. The worker currently supports one active key ID, so key rotation requires a coordinated credential/configuration update and restart. Multi-key overlap/zero-downtime rotation is not implemented.

Before any staging enablement, an operator must:
1. Apply reviewed migrations and the runtime-role script to a disposable/staging database.
2. Create a dedicated LOGIN role with a unique password and grant it membership only in `psz_runtime_inventory_worker`.
3. Provision the database URL and HMAC secret through the documented systemd credential paths.
4. Configure the same key ID/secret and the minimum required grant origins in the trusted caller.
5. Verify loopback reachability, HMAC success, replay rejection, permission denial, database-outage fail-closed behavior, and service restart/shutdown behavior.
6. Keep the unit disabled until the caller identity and target-account authorization policy have been reviewed.

Future CI for this worker must verify TypeScript, build, HTTP adapter behavior, configuration rejection, PostgreSQL role boundaries, and systemd unit syntax. PR #165 does not provide these worker-specific checks because the worker implementation and its deployment artifacts are absent. Even after such CI is added, it will not verify a live deployment, production secrets, external caller connectivity, or target-scale throughput.

The systemd worker unit uses `TimeoutStopSec=150s`, above the maximum configurable 120-second transaction timeout, so graceful shutdown can wait for a bounded in-flight database transaction before destroying the pool. Keep the service stop timeout above the configured transaction timeout.
