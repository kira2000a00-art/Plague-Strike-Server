# Provisioning worker systemd deployment and credentials

The provisioning worker is a separate process from the provider-operation worker.
Install and operate it as `psz-provisioning-worker.service`; do not repoint
`psz-provider-worker.service`, which runs the termination-operation worker.

## Runtime inputs

The provisioning worker requires:

- `DATABASE_URL`: PostgreSQL connection string, loaded from a systemd credential.
- `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`: canonical Base64 encoding of the
  32-byte AES key used by `PostgresServerRegistrationStore`, loaded from a
  systemd credential.
- `DATABASE_SSL`: non-secret explicit `true` or `false` setting.
- `PROVIDER_WORKER_ADAPTER_MODULE`: absolute path to trusted provider adapter
  code. The repository does not contain a production provider adapter.

The application reads the two secrets from the systemd-provided
`CREDENTIALS_DIRECTORY`. For local development only, it accepts the same names
as process environment variables when no systemd credential directory exists.
When systemd provides a credential directory, a missing credential is fatal;
there is no fallback to environment variables. Supplying a secret through both
sources is rejected.

## Credential installation

The unit expects root-managed files:

- `/etc/plague-strike/credentials/provisioning-worker/DATABASE_URL`
- `/etc/plague-strike/credentials/provisioning-worker/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`

Keep the credential directory inaccessible to the service account directly;
systemd stages the credentials into its private credential directory for the
service. Use root ownership and restrictive permissions on source files.
Never place populated values in the example environment file or the repository.

The registration encryption key must be byte-for-byte the same key used by
other processes that encrypt or decrypt `server_registration_outbox` values,
including the server-registration and process-bootstrap workers. Provision
each service's credential file from the same managed secret version. Do not
generate a new key independently for the provisioning worker.

## Operational prerequisites and limits

- Install the matching compiled release under `/opt/plague-strike/current`.
- Install a reviewed provider adapter at the configured absolute path.
- Configure PostgreSQL TLS and its trust chain before enabling the service.
- Create the dedicated `psz-provisioning-worker` service account.
- Validate the unit with `systemd-analyze verify` on the target host.
- Enable/start the unit only after credentials, adapter, schema migrations,
  database permissions, and provider-side idempotency behavior have been
  independently verified.

CI validates TypeScript, tests, deployment-template assertions, and systemd
unit syntax with placeholder credential files. It does not prove that a real
provider adapter, provider API, credential manager, VPS, or production database
works. No production service is enabled or deployed by this change.
