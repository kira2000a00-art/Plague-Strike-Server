# 058 — Process Bootstrap Worker Linux systemd deployment

## Status and boundary

This adds a Linux systemd deployment template for the existing
`server-process-bootstrap-worker-main` entry point. It is a packaging and
operations template only.

It does not include a real cloud provider adapter, provider SDK, secret manager,
VM, database deployment, UE 5.8 Dedicated Server binary, or live server test.
The adapter interface remains provider-neutral. Do not enable this unit until
a concrete adapter has been selected, implemented, reviewed and tested.

## Required prerequisites

Before installation, verify all of the following:

1. A supported Linux host with systemd and Node.js 22 or newer at
   `/usr/bin/node`.
2. A complete immutable application release at
   `/opt/plague-strike/releases/<release-id>`, with the compiled
   `dist/server-process-bootstrap-worker-main.js` and production dependencies.
3. The active `/opt/plague-strike/current` symlink points to that release.
4. PostgreSQL 19 is reachable over TLS with certificate verification enabled.
5. Migrations 014, 022, 025, 026 and 027 are applied by the migration owner.
6. The restricted `psz_server_bootstrap` role and its grants are applied and
   verified according to architecture 057. The worker login must not be an API,
   provider-provisioning, migration, backup or schema-owner identity.
7. The same `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64` used to encrypt the
   registration outbox payload is available through the deployment secret
   manager. Never rotate or replace this key without a separate credential
   re-encryption/rotation plan.
8. A real, trusted adapter module exists at the configured absolute path and
   implements `createDedicatedServerProcessBootstrapProvider()`. The adapter
   must deliver secrets through a private provider secret channel, use stable
   idempotency keys, return non-secret receipts, inspect the exact process
   generation, honor AbortSignal and never log raw credentials.
9. Provider API credentials are injected by the adapter's approved secret
   mechanism. Do not place provider secrets in this example file unless the
   adapter's reviewed contract explicitly requires it.

## Install template

Create a dedicated service identity and protected configuration directory:

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin psz-bootstrap
sudo install -d -o root -g root -m 0755 /opt/plague-strike/providers
sudo install -d -o root -g psz-bootstrap -m 0750 /etc/plague-strike
sudo install -d -o root -g root -m 0700 /etc/plague-strike/credentials/psz-server-bootstrap
sudo install -o root -g root -m 0600 /dev/null /etc/plague-strike/credentials/psz-server-bootstrap/DATABASE_URL
sudo install -o root -g root -m 0600 /dev/null /etc/plague-strike/credentials/psz-server-bootstrap/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64
```

Install the reviewed adapter as root-owned code that the service account can
read but cannot modify. Do not put adapter code in a user-writable directory.

Copy and configure the environment template:

```sh
sudo install -o root -g psz-bootstrap -m 0640 \
  ops/systemd/server-process-bootstrap-worker.env.example \
  /etc/plague-strike/server-process-bootstrap-worker.env
sudoedit /etc/plague-strike/server-process-bootstrap-worker.env
```

Edit the two root-only credential files with `sudoedit`. `DATABASE_URL` must
use the dedicated `psz_server_bootstrap_login` identity. The Base64 encryption
key must decode to exactly 32 bytes and must match the key used for the existing
encrypted registration outbox. Never rotate or replace it without a separate
re-encryption plan. The worker reads both files from systemd's private
`CREDENTIALS_DIRECTORY`; it does not require these secrets in process
environment variables. Keep `DATABASE_SSL=true`; the worker rejects untrusted
TLS certificates.

Install the unit:

```sh
sudo install -o root -g root -m 0644 \
  ops/systemd/psz-server-process-bootstrap-worker.service \
  /etc/systemd/system/psz-server-process-bootstrap-worker.service
sudo systemctl daemon-reload
```

Do not enable or start the service until the database role, migrations,
environment, adapter, provider credentials, and adapter security review are
complete. When approved:

```sh
sudo systemctl enable --now psz-server-process-bootstrap-worker.service
sudo systemctl status psz-server-process-bootstrap-worker.service
sudo journalctl -u psz-server-process-bootstrap-worker.service --since "1 hour ago"
```

## Runtime behavior

- The worker polls every 5 seconds by default and claims up to five operations.
- Each operation timeout defaults to 60 seconds; the database lease defaults
  to 120 seconds and must exceed the timeout by at least 10 seconds.
- Provider secret delivery and process start use stable operation/generation
  idempotency keys. Adapter implementations must make retries safe.
- The worker exits on SIGTERM after aborting in-flight work. The provider
  adapter must honor AbortSignal; systemd allows 90 seconds for shutdown.
- The service has no public health port. Use structured journal events and
  database-backed bootstrap operation states. A systemd active state alone
  does not prove provider API or Dedicated Server readiness.
- The server is not marked ready until the provider reports the expected
  process generation ready and a fresh authenticated heartbeat for that
  generation is present in the registry.

## Operational commands

```sh
sudo systemctl status psz-server-process-bootstrap-worker.service
sudo journalctl -u psz-server-process-bootstrap-worker.service --since "1 hour ago"
sudo systemctl restart psz-server-process-bootstrap-worker.service
sudo systemctl stop psz-server-process-bootstrap-worker.service
```

Never enable a fake/no-op provider adapter in a production environment. A
successful worker startup or empty queue is not proof of a working provider
integration. Actual deployment remains gated on the selected provider adapter,
PostgreSQL 19 restricted-role tests, and a real Linux UE 5.8 Dedicated Server
process integration.
