# Backend worker systemd layout and shared credentials

This document records the checked-in service templates. It is not a production
installation record: no service is enabled, no VPS is provisioned, and no
provider adapter or production secret is supplied by this repository.

## Service ownership

| Unit | Process entry point | Service identity |
|---|---|---|
| `psz-api.service` | `dist/server.js` | `psz-api` |
| `psz-provider-worker.service` | `dist/provider-operation-worker-main.js` | `psz-worker` |
| `psz-provisioning-worker.service` | `dist/provider-provisioning-worker-main.js` | `psz-provisioning-worker` |
| `psz-server-registration-worker.service` | `dist/server-registration-worker-main.js` | `psz-server-registration-worker` |
| `psz-server-process-bootstrap-worker.service` | `dist/server-process-bootstrap-worker-main.js` | `psz-server-process-bootstrap-worker` |
| `psz-matchmaking-worker.service` | `dist/matchmaking-worker-main.js` | `psz-matchmaking-worker` |

There is exactly one checked-in provider-operation unit. Do not create a second
unit that launches the same entry point.

## Credential source rules

The worker entry points use `requiredCredentialOrEnvironment` for required
database and service secrets. When `CREDENTIALS_DIRECTORY` is set by systemd,
the named credential file is authoritative: absence is fatal, and an
environment-variable duplicate is rejected. Environment values remain
available for local development when systemd credentials are not configured.

The API has its own existing credential-aware configuration loader and
`psz-api.service` credential list. The optional server-orchestrator secret is
enabled through `psz-api.service.d/20-server-orchestrator.conf.example`.

## Shared server-orchestrator identity

The server-registration worker and API must use the same orchestrator key ID
and secret. The checked-in examples use key ID `orchestrator-v1`. The secret
must be provisioned as the same managed secret value at:

- `/etc/plague-strike/credentials/shared/SERVER_ORCHESTRATOR_SERVICE_SECRET`

The API drop-in and registration worker unit both load that shared source.
Do not generate different secrets for the two sides.

## Shared registration encryption key

Provisioning, server registration, and process bootstrap workers all use
`SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64` to access the same encrypted
registration outbox data. Their units load the same managed secret source:

- `/etc/plague-strike/credentials/shared/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`

The value must be canonical Base64 for the same 32-byte key across all three
services. Key rotation requires a coordinated data migration and rollout; do
not rotate one service independently.

## Per-service database credentials

Each worker receives a separate PostgreSQL URL credential, allowing distinct
database roles and grants:

- `provider-worker/DATABASE_URL`
- `provisioning-worker/DATABASE_URL`
- `server-registration-worker/DATABASE_URL`
- `server-process-bootstrap-worker/DATABASE_URL`
- `matchmaking-worker/DATABASE_URL`

The API uses its separately managed `/etc/plague-strike/credentials/DATABASE_URL`.
Do not put populated database URLs in environment example files.

## Deployment boundary

The `.env.example` files contain non-secret settings only. Provider adapter
module paths point to trusted external code and are placeholders until a real
adapter is selected, implemented, reviewed, and tested against the provider.

Before enabling any unit on a real host, deployment automation must create the
service account, install root-owned credential source files with restrictive
permissions, install the matching compiled release, apply reviewed database
grants and migrations, validate systemd units on the target OS, and verify
provider-side idempotency and network/TLS behavior. The checked-in CI tests
syntax and application behavior against a disposable PostgreSQL 19 instance;
they do not prove these external deployment conditions.
