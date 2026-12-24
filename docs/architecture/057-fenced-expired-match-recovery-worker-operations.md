# 057 — Fenced expired-match recovery worker operations

## Scope and execution model

The continuous expired-match recovery worker is a standalone Node.js process. It repeatedly claims a bounded set of fenced recovery-shard leases and reconciles expired matches through the PostgreSQL maintenance store.

It is separate from the HTTP API and from the provider-operation/provisioning workers. It does not form matches, allocate servers, create match results, terminate provider resources, or restart Dedicated Server processes.

The worker uses the same sharded recovery entrypoint as the updated maintenance command. Both paths coordinate through the 16 PostgreSQL shard-ownership rows and fencing epochs. A shard can be processed only by the current lease owner. Do not run the legacy global-cursor recovery entrypoint concurrently with this sharded worker.

This document describes a deployment template only. No production database, host, systemd service, migration, or worker has been configured or enabled by this repository change.

## Required database state

Before starting the service, a database operator must apply the reviewed migrations using the migration-owner procedure:

- `032_expired_match_recovery_scan_cursor.sql`
- `033_expired_match_recovery_shards.sql`

The worker does not apply migrations. Startup performs a fail-closed preflight:

1. Confirms `public.schema_migrations` exists.
2. Confirms ledger versions `032` and `033` map to the exact expected migration filenames.
3. Confirms both shard ownership/cursor tables and the required match shard columns exist.
4. Confirms there are exactly 16 ownership rows and 16 cursor rows.
5. Confirms the connected PostgreSQL identity is a dedicated LOGIN role without SUPERUSER, CREATEDB, CREATEROLE, REPLICATION, BYPASSRLS, INHERIT, or membership in another role.

A missing ledger, mismatched migration name, missing relation/column, incomplete seed set, or privileged/inherited database identity prevents the worker loop from starting. The migration-owner connection is deliberately rejected by this preflight. This preflight verifies schema presence, seed counts, and role attributes; it is not a substitute for reviewing migration checksums or testing the migration on a restored production-like backup.

The worker's database identity must be a dedicated runtime role with only the privileges required by recovery. Do not use a PostgreSQL superuser or migration-owner credential. The reviewed grant script is `ops/postgres/grant-expired-match-recovery-worker.sql`. It grants schema usage, narrowly scoped column-level SELECT and UPDATE privileges, and SELECT on the migration ledger. It does not grant INSERT, DELETE, TRUNCATE, sequence access, schema ownership, or broad table privileges. The script requires a pre-created LOGIN role with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`; do not grant that role membership in any other role. It validates those role attributes before applying grants. The CI migration-runner integration test applies this exact script to a disposable PostgreSQL role, runs the startup preflight and an empty fenced recovery cycle as that role, checks the required DML/locking permissions, and verifies that sensitive grant-token reads and unrelated writes remain denied.

## Runtime configuration

Copy `ops/systemd/expired-match-recovery-worker.env.example` to:

```text
/etc/plague-strike/expired-match-recovery-worker.env
```

Replace the database URL placeholder and set `DATABASE_SSL=true` for production with a valid certificate chain. The process requires an explicit `DATABASE_SSL=true|false`; `DATABASE_SSL_CA` is accepted only when TLS is enabled. Do not disable certificate verification to work around a trust-chain problem.

| Variable | Default | Accepted range / behavior |
|---|---:|---|
| `DATABASE_URL` | required | PostgreSQL URL |
| `DATABASE_SSL` | required | Explicit `true` or `false` |
| `DATABASE_SSL_CA` | unset | Optional CA only with TLS enabled |
| `EXPIRED_MATCH_RECOVERY_PG_POOL_MAX` | 20 | 1–30 connections |
| `EXPIRED_MATCH_RECOVERY_POLL_INTERVAL_MS` | 10000 | 250–60000 ms |
| `EXPIRED_MATCH_RECOVERY_BATCH_SIZE` | 6 | 1–1000 per claimed shard |
| `EXPIRED_MATCH_RECOVERY_LEASE_SECONDS` | 900 | 10–900 seconds |
| `EXPIRED_MATCH_RECOVERY_MAX_SHARDS` | 16 | 1–16 shard leases per cycle |

At the default batch size and maximum shard count, a cycle can process at most 96 candidate matches (6 × 16), subject to available leases and actual candidates. This is a per-cycle work bound, not a throughput or latency guarantee. Before each candidate reconciliation, the worker renews the shard lease using the configured lease duration. If renewal fails because the lease expired or ownership changed, the batch stops fail-closed; the durable shard cursor allows unprocessed expired matches to be rediscovered on a later sweep. Each active match reconciliation also holds a shared lock on the ownership row through its transaction, preventing takeover during that protected transaction. The worker retries failed cycles with capped exponential backoff; the runtime caps the delay at 60 seconds.

The configured PostgreSQL pool maximum is per worker process. Account for every replica and other application pools when setting database connection limits. Increasing worker replicas or batch sizes is not evidence of higher safe throughput; measure lock waits, transaction duration, database CPU/IO, and recovery lag under representative load first.

## Release layout and service identity

The systemd template expects:

- immutable releases under `/opt/plague-strike-recovery/releases/<release-id>`;
- active symlink `/opt/plague-strike-recovery/current`;
- environment file `/etc/plague-strike/expired-match-recovery-worker.env`;
- service account/group `psz-recovery:psz-recovery`;
- unit `psz-expired-match-recovery-worker.service`.

Each release must include the compiled entry point `dist/expired-match-recovery-worker-main.js`, `package.json`, production `node_modules/pg`, and migration files 032/033. The switch script rejects release trees containing symlinks and makes the selected release root-owned and non-writable.

Install the service template only after reviewing the host-specific account, filesystem, Node.js path, database connectivity, and secret-injection arrangements. The unit is hardened and runs as an unprivileged service account. The real environment file must be root-owned, readable by the service group only, and must never be committed or copied into a public artifact.

## Controlled rollout

1. Build a clean release from the reviewed commit using the repository's locked dependencies. Run type-check, tests, and production build in CI or an equivalent controlled environment.
2. Back up the target database and verify that the backup can be restored in a separate environment.
3. Apply migrations 032 and 033 using the migration owner, as a separate database change. Do not execute migration files from the worker release-switch script.
4. Verify the migration ledger filenames/checksums with the project's migration tooling and verify all 16 shard ownership and cursor seed rows.
5. Create a dedicated LOGIN role with no elevated attributes and no role memberships. Set its password through the database's approved secret procedure (for interactive `psql`, use `\\password psz_expired_match_recovery`; do not put the password in shell history or source control). Apply the reviewed grants with `PGOPTIONS="-c psz.expired_match_recovery_role=psz_expired_match_recovery" psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/postgres/grant-expired-match-recovery-worker.sql`. Verify startup and a bounded recovery cycle against a disposable PostgreSQL 19 database using that role.
6. Install the systemd unit and the root-owned environment file. Do not enable or start the service until the preceding checks pass.
7. Place the complete immutable release under `/opt/plague-strike-recovery/releases/<release-id>`.
8. Activate it with `sudo bash scripts/switch-expired-match-recovery-worker-release.sh <release-id>`. The script serializes switches with a lock, atomically changes the `current` symlink, restarts the service, checks systemd activation, and attempts to restore the previous release if that check fails.
9. After switching, inspect `systemctl show` for `ActiveState=active`, `SubState=running`, and a non-zero `MainPID`; then inspect the journal for a fresh `expired_match_recovery_worker_started` event. This event is emitted only after the database connection and schema/role preflight succeed. Confirm a subsequent `expired_match_recovery_worker_cycle_succeeded` event within the configured polling/retry window before treating recovery as operational.
10. Inspect the service restart count, journal, and database metrics before increasing polling frequency, batch size, shard count, or replica count.

The release-switch script does not apply migrations, create the database role, install secrets, enable the service, or prove that recovery is operational. Its `systemctl is-active` check is only a shallow activation check: with `Restart=on-failure`, a service entering an automatic restart cycle can appear active/activating during the check. The script's success message is therefore not a readiness or recovery guarantee. Operators must independently verify `SubState=running`, a non-zero `MainPID`, a fresh `expired_match_recovery_worker_started` journal event (which follows startup preflight), and a subsequent successful cycle event. A successful cycle confirms one completed cycle, not global queue emptiness or production capacity.

## Operations and failure handling

Useful host-side checks:

```sh
sudo systemctl status psz-expired-match-recovery-worker.service
sudo journalctl -u psz-expired-match-recovery-worker.service -n 200 --no-pager
sudo systemctl stop psz-expired-match-recovery-worker.service
```

The worker logs startup/shutdown, every successful recovery cycle (including empty cycles with zero counters), and safe failure events. The `expired_match_recovery_worker_cycle_succeeded` event is the freshness signal for a completed cycle; if it stops appearing beyond the configured poll interval plus bounded retry/backoff and cycle duration, investigate the process and database. The event reports `shardsClaimed` (the number of shard leases actually acquired by this cycle), plus `examined`, `recovered`, `skipped`, and `inconsistent` counts, without exposing SQL text, credentials, or raw database errors. A cycle with `shardsClaimed: 0` did not acquire ownership of any shard; it must not be interpreted as proof that the queue is empty. A cycle with `shardsClaimed > 0` and `examined: 0` completed scans of owned shards without finding expired candidates in those scans. Neither counter alone proves global queue emptiness because other workers may own shards. Startup errors are emitted with a generic error code; do not expect raw database errors in application logs. Diagnose connection, permission, schema, and lock issues through approved database/host observability without exposing credentials.

A normal SIGTERM/SIGINT stops new cycles and waits for the current recovery cycle to settle before the pool closes. The systemd stop timeout must remain greater than the maximum measured cycle/shutdown duration. If the process is forcibly killed, the shard lease expires and another worker can claim the shard after the fencing lease permits it; inspect recovery lag and database health before repeatedly restarting a failing process.

The maintenance CLI and this worker may use the same fenced sharded recovery mechanism. Do not run two unfenced legacy global-cursor recovery paths alongside the sharded worker. Do not manually edit ownership epochs, cursor rows, or match recovery state to force progress.

## Monitoring and capacity validation

Before production use, define alerts and dashboards for at least:

- worker process availability and restart count;
- last successful non-empty/empty cycle and consecutive cycle failures;
- age/count of expired allocated and in-progress matches;
- shard lease claim conflicts, lease expirations, and recovery progress;
- PostgreSQL pool saturation, connection failures, lock waits, deadlocks, CPU, IO, and transaction latency;
- count of inconsistent matches requiring operator review.

The repository CI exercises the worker runtime, startup schema preflight with mocked pool responses, fenced recovery against disposable PostgreSQL 19, and release-switch behavior in an isolated temporary directory. CI does not validate production grants, production data shape, real systemd operations, live provider termination, 100k concurrent users, or a production recovery SLO.

No online-capacity claim should be derived from the configured batch size, shard count, or CI success. Establish safe throughput with production-like load tests and measured database/worker headroom before scaling the service.
