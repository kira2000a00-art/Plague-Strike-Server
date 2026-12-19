# 058 — Process Bootstrap Worker Linux systemd deployment

## Status and boundary

This is a Linux systemd deployment template for the existing
`server-process-bootstrap-worker-main` entry point. It is packaging and
operations documentation only.

It does not provide a cloud provider adapter, provider SDK, secret manager,
VPS, database deployment, UE 5.8 Dedicated Server binary, or live integration
test. Do not enable the unit until the real adapter and its credentials have
been selected, implemented, reviewed, and tested.

## Required prerequisites

1. Linux with systemd 247 or newer and Node.js 22 at `/usr/bin/node`.
2. An immutable application release at `/opt/plague-strike/current` with
   `dist/server-process-bootstrap-worker-main.js` and production dependencies.
3. PostgreSQL 19 reachable with TLS certificate verification enabled.
4. Migrations 014, 022, 025, 026 and 027 applied by the migration owner.
5. The restricted `psz_server_bootstrap` privilege group and dedicated
   `psz_server_bootstrap_login` database identity provisioned and verified
   according to architecture 057.
6. The same 32-byte Base64
   `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64` used for registration outbox
   encryption. Key rotation requires a separate re-encryption plan.
7. A trusted adapter module implementing
   `createDedicatedServerProcessBootstrapProvider()`. It must use stable
   idempotency keys, return non-secret receipts, inspect the exact process
   generation, honor AbortSignal, and never log raw credentials.

## Install

Create the dedicated operating-system identity, configuration directory, and
root-only credential source directory:

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin psz-bootstrap
sudo install -d -o root -g psz-bootstrap -m 0750 /etc/plague-strike
sudo install -d -o root -g root -m 0700 /etc/plague-strike/credentials/psz-server-bootstrap
sudo install -o root -g root -m 0600 /dev/null /etc/plague-strike/credentials/psz-server-bootstrap/DATABASE_URL
sudo install -o root -g root -m 0600 /dev/null /etc/plague-strike/credentials/psz-server-bootstrap/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64
sudo install -o root -g psz-bootstrap -m 0640 /dev/null /etc/plague-strike/server-process-bootstrap-worker.env
```

Populate the two credential files through the host's approved secret manager.
The database URL must use the dedicated `psz_server_bootstrap_login` identity.
Do not reuse API, provider-worker, migration-owner, or schema-owner credentials.

If the PostgreSQL service uses a private CA, install the public CA certificate
in a separate readable path; this certificate is not a secret credential:

```sh
sudo install -d -o root -g psz-bootstrap -m 0750 /etc/plague-strike/ca
sudo install -o root -g psz-bootstrap -m 0640 /dev/null /etc/plague-strike/ca/database-ca.pem
```

Set `DATABASE_SSL_CA_FILE=/etc/plague-strike/ca/database-ca.pem` in the
non-secret environment file. Do not place this file in the root-only
systemd-credential source directory because the worker reads the CA file
directly.

Copy the non-secret environment template:

```sh
sudo install -o root -g psz-bootstrap -m 0640 \
  ops/systemd/server-process-bootstrap-worker.env.example \
  /etc/plague-strike/server-process-bootstrap-worker.env
sudoedit /etc/plague-strike/server-process-bootstrap-worker.env
```

Install the provider adapter as root-owned code that `psz-bootstrap` can read
but cannot modify. Provider API credentials must be delivered through the
adapter's reviewed secret mechanism; do not add them to the environment file.

Install and verify the unit:

```sh
sudo install -o root -g root -m 0644 \
  ops/systemd/psz-server-process-bootstrap-worker.service \
  /etc/systemd/system/psz-server-process-bootstrap-worker.service
sudo systemctl daemon-reload
sudo systemd-analyze verify psz-server-process-bootstrap-worker.service
```

Do not enable or start the service until the database role, migrations,
credentials, adapter, and provider integration are complete and reviewed.

## Runtime and shutdown

- The default poll interval is 5 seconds and the default batch size is five.
- The default operation timeout is 60 seconds; the configured maximum is
  300 seconds. The default database lease is 120 seconds and must exceed the
  operation timeout by at least 10 seconds.
- The service runs as the dedicated `psz-bootstrap` OS identity, not the
  shared `psz-worker` account.
- Secrets are supplied using systemd `LoadCredential=` and read from
  `CREDENTIALS_DIRECTORY`. In systemd launches, missing required credentials
  must fail startup; environment fallback is not permitted for the database
  URL or registration encryption key.
- `TimeoutStopSec=360s` gives the worker time to abort and shut down within
  its maximum 300-second operation timeout. The provider adapter must honor
  AbortSignal; systemd's timeout is not a substitute for cooperative cancel.
- The unit exposes no public health port. A running systemd unit or empty queue
  does not prove that a provider process or game server is ready.
- Readiness requires the expected process generation to be reported ready and
  a fresh authenticated heartbeat for that generation.

## Operational commands

```sh
sudo systemctl enable --now psz-server-process-bootstrap-worker.service
sudo systemctl status psz-server-process-bootstrap-worker.service
sudo journalctl -u psz-server-process-bootstrap-worker.service --since "1 hour ago"
sudo systemctl restart psz-server-process-bootstrap-worker.service
sudo systemctl stop psz-server-process-bootstrap-worker.service
```

Never enable a fake/no-op adapter in production. A real deployment remains
blocked until the provider adapter, PostgreSQL 19 restricted-role tests, and
Linux Dedicated Server process integration have been verified.
