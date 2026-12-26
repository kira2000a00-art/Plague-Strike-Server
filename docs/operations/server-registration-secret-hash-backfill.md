# Server registration secret-hash backfill

This is a one-time, controlled rollout procedure for migration 096 and the digest-only registration worker.

## Preconditions

- Apply migrations through 096 using the normal migration pipeline.
- Deploy the provisioning writer that stores both `heartbeat_token_hash` and `admission_credential_hash` for every new outbox row.
- Apply the reviewed `ops/postgres/runtime-roles.sql` grants.
- Keep the old registration worker stopped during the cutover. Do not run old and digest-only registration workers concurrently.
- Keep the process-bootstrap worker running only if it is already compatible with the digest verification change; it must retain ciphertext read access and the encryption key.
- Do not assume the outbox is empty. The backfill scans all rows, regardless of status.

## Temporary database identity

Create a temporary login as a database administrator. Use a generated password stored only in the credential manager; do not place it in shell history or source control.

```sql
CREATE ROLE psz_registration_backfill LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\password psz_registration_backfill
GRANT psz_runtime_registration_backfill TO psz_registration_backfill;
```

The temporary role can read only the two encrypted credential columns and existing digest columns in `server_registration_outbox`, and can update only the two digest columns. It has no access to `server_instances`.

Store its PostgreSQL connection URL in a root-owned systemd credential file, for example:

- `/etc/plague-strike/credentials/registration-backfill/DATABASE_URL`

Store the existing 32-byte registration encryption key in a separate root-owned systemd credential file:

- `/etc/plague-strike/credentials/registration-backfill/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`

Do not create a new encryption key. The backfill must use the same key and associated-data format that encrypted the existing rows.

## Run

Run the built command in a transient systemd unit so the database URL and encryption key are delivered as credentials rather than command-line arguments or ordinary environment variables:

```sh
systemd-run --wait --collect --unit=psz-registration-secret-hash-backfill \
  --property=User=psz-server-registration-worker \
  --property=Group=psz-server-registration-worker \
  --property=WorkingDirectory=/opt/plague-strike/current \
  --property=LoadCredential=DATABASE_URL:/etc/plague-strike/credentials/registration-backfill/DATABASE_URL \
  --property=LoadCredential=SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64:/etc/plague-strike/credentials/registration-backfill/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 \
  --setenv=DATABASE_SSL=true \
  /usr/bin/node /opt/plague-strike/current/dist/backfill-server-registration-secret-hashes.js
```

The command processes bounded batches, locks rows with `SKIP LOCKED`, verifies any pre-existing digest before writing, and emits only a completion count. It exits unsuccessfully if rows remain unbackfilled or a digest does not match its ciphertext. Resolve the cause and rerun; the operation is resumable.

## Cutover checks

Before starting the digest-only registration worker:

1. Confirm the backfill completion event reports `rowsMissingHashes: 0`.
2. Independently query as an administrator:

   ```sql
   SELECT COUNT(*) AS rows_missing_hashes
   FROM public.server_registration_outbox
   WHERE heartbeat_token_hash IS NULL OR admission_credential_hash IS NULL;
   ```

   The result must be zero.
3. Confirm the registration worker login inherits only `psz_runtime_server_registration_worker`.
4. Confirm that login cannot select `heartbeat_token_ciphertext` or `admission_credential_ciphertext`, and that its systemd unit has no encryption-key credential.
5. Start the digest-only registration worker and verify successful registration and bootstrap in CI/staging before production rollout.

After successful cutover, revoke and drop the temporary login:

```sql
REVOKE psz_runtime_registration_backfill FROM psz_registration_backfill;
DROP ROLE psz_registration_backfill;
```

Do not delete or rewrite the ciphertext columns: the process-bootstrap worker still needs them to deliver the original credentials. Do not remove its encryption-key access.

## Safety boundary

This runbook does not authorize production deployment or execution. The backfill has not been run against Render or any external database by this change. Production execution requires a separately approved rollout window and a verified backup/restore path.
