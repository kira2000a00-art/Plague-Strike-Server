# 035 — Provider worker Linux systemd deployment template

## Scope

This document packages the existing standalone Node.js provider worker as a Linux systemd service. It is a deployment template, not a production deployment. It does not select a cloud provider, install a provider SDK, create a provider adapter, provision a VM, configure a database, or create credentials.

The service assumes this filesystem layout:

- immutable application releases: `/opt/plague-strike/releases/<release-id>`
- active release symlink: `/opt/plague-strike/current`
- trusted provider adapter: `/opt/plague-strike/providers/provider-adapter.mjs`
- environment file: `/etc/plague-strike/provider-worker.env`
- service identity: `psz-worker:psz-worker`

Change the unit and instructions together if a deployment uses another layout. Do not place adapter code or the environment file in a user-writable directory.

## Release prerequisites

Before enabling the service, the deployment must have:

1. A supported Linux host with systemd and Node.js 22 or newer at `/usr/bin/node`.
2. A trusted, reviewed provider adapter module exporting `createDedicatedServerProviderAdapter({ signal })`.
3. A PostgreSQL database reachable from the host, with migrations 001–017 applied by the database migration owner.
4. A runtime database identity with only the privileges required by the API and worker. Do not run the worker as the schema owner or PostgreSQL superuser.
5. A valid TLS trust chain for PostgreSQL. Keep `DATABASE_SSL=true`; do not disable certificate verification to bypass a TLS error.
6. A deployment-managed secret source for the database URL and any provider credentials used by the adapter.

The API and worker must connect to the same database/schema. The API's worker-summary endpoint uses its configured heartbeat threshold; the worker heartbeat interval defaults to 10 seconds.

## Build the release

From a clean checkout of the intended commit:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Deploy the complete release, including `dist/`, `migrations/`, `package.json`, `package-lock.json`, and production dependencies. The worker starts the compiled entry point and does not run TypeScript source.

Apply database migrations as a separate controlled release step, using the migration-owner credentials and the project's documented migration procedure. Confirm migration status is clean before starting the API or worker. Do not give schema-owner credentials to the worker.

### Provisioning worker rollout ordering (required)

Migration 062 changes the database contract used by the provisioning worker. Any deployment that applies this migration or changes that worker must ensure that no older provisioning-worker process can claim or process provisioning operations during the migration.

**Important service distinction:** the existing `psz-provider-worker.service` unit and `switch-provider-worker-release.sh` deploy `provider-operation-worker-main.js`. That is the provider-operation/outbox worker, not `provider-provisioning-worker-main.js`. Stopping or restarting that unit does not stop or deploy the provisioning worker. Do not use it as a substitute.

The provisioning worker currently has a separate process entry point, but this repository does not define a dedicated systemd unit or release-switch script for it. Therefore, do not treat the existing provider-worker deployment script as a complete provisioning-worker rollout mechanism. Before deploying a real provisioning worker, add and verify its own service identity, environment/credential policy, graceful-stop timeout, release switch, and deployment checks.

Until that dedicated deployment mechanism exists, the safe migration procedure is:

1. Confirm that no provisioning-worker process is deployed or running. If one is running under an external supervisor, stop it through that actual supervisor and verify that it has exited. Do not infer its state from `psz-provider-worker.service`.
2. Apply the reviewed migrations using the migration-owner credentials.
3. Run `npm run migrate -- status` and confirm migration 062 is applied with no checksum mismatch or pending migrations.
4. Only start a provisioning worker built from code compatible with the applied schema. Keep old and new provisioning-worker versions from running concurrently.
5. Verify the actual provisioning-worker process, its journal, and DB-backed queue state before declaring rollout complete.

The API may remain available while provisioning is paused: it can persist durable provisioning intents, but those intents must not be processed until the compatible worker starts. If migration or activation fails, keep provisioning paused until database/code compatibility is reviewed. Application rollback must not roll back schema migrations; use only a worker release compatible with the already-applied schema.
## Install the service

Create a dedicated system account and directories (adapt ownership to the release process):

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin psz-worker
sudo install -d -o root -g root -m 0755 /opt/plague-strike/releases
sudo install -d -o root -g root -m 0755 /opt/plague-strike/providers
sudo install -d -o root -g psz-worker -m 0750 /etc/plague-strike
```

Install each reviewed application build into a new, immutable directory under `/opt/plague-strike/releases/<release-id>`; do not overwrite a release directory. The `current` symlink is switched only by the release-switch script below. Install the provider adapter separately as root-owned, non-writable by the service account. Copy `ops/systemd/provider-worker.env.example` to `/etc/plague-strike/provider-worker.env`, replace placeholders, and restrict access:

```sh
sudo chown root:psz-worker /etc/plague-strike/provider-worker.env
sudo chmod 0640 /etc/plague-strike/provider-worker.env
```

The environment file is a secret-bearing deployment artifact. Never commit the real file, print it in logs, attach it to support tickets, or expose it through a web server. Use the deployment platform's secret-management process to inject database and provider credentials.

Install and enable the unit:

```sh
sudo install -o root -g root -m 0644 ops/systemd/psz-provider-worker.service /etc/systemd/system/psz-provider-worker.service
sudo systemctl daemon-reload
sudo systemctl enable psz-provider-worker.service
```

Do not enable the service until the real adapter module, database permissions, migrations, and secret injection have been verified. The example adapter path is intentionally not supplied by this repository.

## Service behavior and hardening

The unit:

- runs as an unprivileged dedicated system user;
- reads a root-owned environment file;
- restarts on process failure;
- sends SIGTERM during normal stop/restart;
- allows up to 360 seconds for graceful shutdown;
- uses a private temporary directory and device namespace;
- makes the host filesystem read-only to the service;
- blocks privilege escalation and restricts address families;
- writes structured application output to the system journal.

The worker must not require local writable state. Provider adapter code and configuration must remain root-owned. If a future adapter requires a local writable directory, document the exact need and grant only that path; do not remove filesystem hardening globally.

`TimeoutStopSec=360s` is an operational ceiling, not a guarantee that an arbitrary adapter will stop. The adapter must honor AbortSignal and finish provider requests within the configured operation timeout. Align the systemd stop timeout with the maximum batch/shutdown duration after measuring the actual adapter behavior.


## Versioned release and rollback

Use a unique release ID for every build (for example, the full Git commit SHA). Never modify a release directory after it has been activated. Prepare a release directory containing the complete built application: `dist/`, `package.json`, production `node_modules/`, and any runtime files required by the worker. Apply migrations separately and only with a reviewed, backward-compatible migration plan.

Example preparation from a clean checkout (run in a build environment, not as the service account):

```sh
npm ci
npm run typecheck
npm test
npm run build
npm prune --omit=dev
```

Copy the resulting complete release into `/opt/plague-strike/releases/<release-id>` as root-owned files. Ensure the provider adapter at `/opt/plague-strike/providers/provider-adapter.mjs` remains present and matches the adapter contract expected by this release. Do not overwrite an existing release ID.

After installing the service unit and environment file, switch to a prepared release:

```sh
sudo bash scripts/switch-provider-worker-release.sh <release-id>
```

The script validates the release layout, serializes concurrent switch attempts with `flock`, atomically replaces the `current` symlink, restarts the service, and checks that systemd reports it active. If activation fails, it attempts to restore the previous symlink and restart the previous release. If no previous release exists, it stops the service and removes the `current` symlink. Inspect the journal and worker registry after every switch; an active systemd state is not proof that the provider API or cloud operations work correctly.

Keep at least one known-good previous release until the new release has passed operational observation. Manual rollback is performed by running the same script with the previous release ID. Do not delete a release while it is active or while a rollback may still be required.

The switch script does not run database migrations, change provider adapters, or guarantee compatibility between application code and schema. Use expand/contract database migrations: deploy schema changes that remain compatible with both old and new code, switch and observe the worker, and only remove old schema elements in a later release after all consumers have moved. Never automatically roll back schema migrations as part of an application rollback.

## Operations

Inspect service status and recent logs:

```sh
sudo systemctl status psz-provider-worker.service
sudo journalctl -u psz-provider-worker.service --since "1 hour ago"
```

Restart after a controlled release:

```sh
sudo systemctl restart psz-provider-worker.service
```

The worker does not expose a public health port. Use both:

- journal events for process startup, batches, health transitions and shutdown;
- authenticated API route `POST /internal/provider-workers/summary` for DB-backed process liveness;
- authenticated API route `POST /internal/provider-operations/summary` for queue backlog, expired leases and dead-letter count.

Alert on stale workers, dead-letter operations, expired leases, and sustained growth in pending-operation age. A fresh DB heartbeat proves process-to-database communication, not provider API health or game-server health.

## Rollback and failure handling

If a release fails, use the release-switch script with the previous immutable release ID; do not overwrite release files in place. Restore a previous provider adapter only through a separately reviewed adapter deployment procedure. Do not roll back already-applied schema migrations by deleting migration records or manually editing schema_migrations. Database schema rollback requires a separately reviewed forward-compatible migration plan.

If a worker is killed unexpectedly, the operation lease expires and another worker can claim the operation. The provider adapter must use the operation ID as an idempotency/reconciliation key because the provider may have completed the side effect before the worker persisted its acknowledgement.

## Automated template verification

Run the repository's static deployment-template checks before packaging a release:

```sh
npm run verify:deployment
```

The check verifies the expected systemd identity, paths, compiled worker entry point, restart/shutdown behavior, required hardening directives, PostgreSQL TLS setting, and placeholder-only environment example. The GitHub Actions workflow runs this check on pushes and pull requests and validates the release-switch script's Bash syntax with `bash -n`.

This is a static consistency check. It does not parse the unit with systemd, prove that the target host supports every directive, validate file ownership or permissions on a deployed host, or exercise service startup. On the target Linux distribution, run `systemd-analyze verify /etc/systemd/system/psz-provider-worker.service` after installing the unit and before enabling it.

## Not yet implemented or verified

- No actual Linux host or systemd service has been installed or started.
- No real provider adapter or cloud provider has been selected.
- No provider credentials, production database, firewall rules, DNS, TLS endpoint, backup schedule or alert destination has been configured.
- The unit and release-switch script have not been exercised on a real target distribution or host.
- The 360-second shutdown allowance must be validated against a real provider adapter and expected batch duration.

This repository template is a reviewable starting point. It is not evidence of a live deployment.
