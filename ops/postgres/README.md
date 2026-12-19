# PostgreSQL runtime roles

## Process Bootstrap Worker

Use a NOLOGIN privilege role plus a separate LOGIN identity. This keeps
application permissions separate from the credential-bearing database login.

Run as a PostgreSQL administrator, replacing the login name only if the
deployment uses a different naming convention:

```sql
CREATE ROLE psz_server_bootstrap
  NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

CREATE ROLE psz_server_bootstrap_login
  LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

GRANT psz_server_bootstrap TO psz_server_bootstrap_login;
```

Set the login password using the interactive `\\password psz_server_bootstrap_login`
command in `psql`, or inject an equivalent provider-managed authentication
secret. Do not put a password in this repository or in a shell command that
may be saved in terminal history.

Then, as the database owner, apply the grants to the target database:

```sh
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
  -f ops/postgres/psz-server-bootstrap-role-grants.sql
```

Configure the worker's `DATABASE_URL` with the dedicated
`psz_server_bootstrap_login` identity. Do not reuse the API, provider
provisioning, migration, backup, or schema-owner credentials.

The grant script verifies that the privilege role is not elevated and is not
itself a member of another role. It intentionally does not create login roles
or manage passwords. Review all memberships and grants on the login identity
as well: PostgreSQL privileges are additive.

## Effective privilege checks

Run as an administrator after applying the grants. The login identity should
inherit the expected SELECT access on the three reference tables and the
bootstrap queue:

```sql
SELECT
  has_table_privilege('psz_server_bootstrap_login',
    'public.server_process_bootstrap_operations', 'SELECT') AS bootstrap_select,
  has_table_privilege('psz_server_bootstrap_login',
    'public.server_process_bootstrap_operations', 'INSERT') AS bootstrap_table_insert,
  has_table_privilege('psz_server_bootstrap_login',
    'public.server_process_bootstrap_operations', 'UPDATE') AS bootstrap_table_update,
  has_table_privilege('psz_server_bootstrap_login',
    'public.provider_provisioning_operations', 'INSERT') AS provisioning_insert,
  has_table_privilege('psz_server_bootstrap_login',
    'public.provider_provisioning_operations', 'UPDATE') AS provisioning_update,
  has_table_privilege('psz_server_bootstrap_login',
    'public.server_registration_outbox', 'INSERT') AS registration_insert,
  has_table_privilege('psz_server_bootstrap_login',
    'public.server_instances', 'UPDATE') AS server_registry_update;
```

The column-level grants on reference tables do not imply table-level SELECT.
Verify allowed and denied column access explicitly:

```sql
SELECT
  has_column_privilege('psz_server_bootstrap_login',
    'public.provider_provisioning_operations', 'completed_at', 'SELECT') AS can_read_completed_at,
  has_column_privilege('psz_server_bootstrap_login',
    'public.provider_provisioning_operations', 'immutable_spec', 'SELECT') AS cannot_read_immutable_spec,
  has_column_privilege('psz_server_bootstrap_login',
    'public.server_registration_outbox', 'heartbeat_token_ciphertext', 'SELECT') AS can_read_encrypted_heartbeat,
  has_column_privilege('psz_server_bootstrap_login',
    'public.server_registration_outbox', 'region', 'SELECT') AS cannot_read_registration_region,
  has_column_privilege('psz_server_bootstrap_login',
    'public.server_instances', 'admission_credential_hash', 'SELECT') AS can_read_admission_digest,
  has_column_privilege('psz_server_bootstrap_login',
    'public.server_instances', 'heartbeat_token_hash', 'SELECT') AS cannot_read_heartbeat_digest;
```

The expected booleans are true for the explicitly granted columns and false
for the denied columns/operations. Also run a controlled integration test
against PostgreSQL 19 using the restricted login to exercise the full worker
lifecycle; privilege introspection alone is not a substitute for that test.
