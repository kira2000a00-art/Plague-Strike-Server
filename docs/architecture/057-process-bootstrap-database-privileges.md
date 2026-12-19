# 057 — Process Bootstrap Worker PostgreSQL privileges

## Status

This document defines a least-privilege database access profile for the existing
`server-process-bootstrap-worker-main` process. The accompanying SQL is
an operator-applied grant script, not an application migration. It has not been
applied to any database and has not been validated against a live PostgreSQL
instance in this repository.

## Runtime identity

Use a dedicated role named `psz_server_bootstrap`. Do not reuse the API,
provider-provisioning worker, migration owner, backup identity, or table owner.
The role must not be a superuser, database/schema owner, or member of a role
that has broader write privileges.

Provision the login and its authentication secret through the selected
PostgreSQL provider's secret-management process. Never commit a real password
or place it in this repository. The worker reads `DATABASE_URL` and
requires explicit `DATABASE_SSL`; TLS certificate verification remains
enabled when SSL is used.

## Query-derived access matrix

The grants were derived from the current SQL in:
- `src/postgres-server-process-bootstrap-worker.ts`
- `src/postgres-server-process-bootstrap-worker-runtime.ts`
- `src/postgres-server-process-bootstrap-worker-main.ts`
- `src/postgres-server-process-bootstrap-store.ts`
- `src/postgres-server-registration-store.ts`

| Table | Required access | Reason |
|---|---|---|
| `provider_provisioning_operations` | Column-level SELECT only | Enqueue bootstrap only after provisioning completed; read operation/server/registration references. |
| `server_registration_outbox` | Column-level SELECT only | Verify completed registration and read encrypted heartbeat/admission credential payloads for the exact server generation. |
| `server_instances` | Column-level SELECT only | Fence provider/server identity and process generation; check current state, heartbeat freshness and active credential digest. |
| `server_process_bootstrap_operations` | SELECT, INSERT on six identity columns, UPDATE on workflow columns | Own the durable bootstrap queue, leases, receipts, retry state and readiness transition. |

The worker does not need DELETE, TRUNCATE, table ownership, schema CREATE,
migration privileges, or write access to the provisioning, registration, or
server registry tables.

The SQL grants column-level reads on the three reference tables so the worker
does not receive broad table-level SELECT access to unrelated fields. The
bootstrap queue contains only identifiers, non-secret receipts and workflow
state; raw credentials remain encrypted in the registration outbox and are
decrypted only in worker memory.

## Apply procedure

1. Apply migrations 014, 022, 025, 026 and 027 using the migration owner.
2. Create/provision `psz_server_bootstrap` as a restricted runtime login
   (or a NOLOGIN group role with a separately managed login member).
3. Review inherited memberships and existing grants. PostgreSQL privileges are
   additive; this script cannot remove privileges inherited from other roles.
4. As the database owner, run
   `ops/postgres/psz-server-bootstrap-role-grants.sql` against the
   target database.
5. Set `DATABASE_URL` to the dedicated worker identity through the host's
   secret manager. Never copy API, migration-owner or provider-worker credentials.
6. Verify effective privileges using `has_table_privilege` and
   `has_column_privilege` before enabling the service.

The grant script expects the role to exist and fails closed if it does not.
It grants CONNECT to the current database, USAGE on schema `public`, and
revokes CREATE on that schema from the worker role. If the application is
deployed into a schema other than `public`, the unqualified SQL and
grant script must be changed together and reviewed.

## Verification gate

Before a deployment is approved, test with the actual restricted role against
PostgreSQL 19:
- bootstrap enqueue, claim, secret-delivery receipt, start receipt, defer,
  retry/dead-letter and ready transition succeed;
- reading unrelated columns from provisioning, registration and server tables
  is denied;
- INSERT/UPDATE/DELETE on those three reference tables is denied;
- DELETE/TRUNCATE on the bootstrap queue is denied;
- CREATE in schema public and DDL/migration operations are denied;
- the worker cannot access any table or function outside its documented needs.

This repository change is a privilege specification and grant script only.
It is not evidence that a production database role, service, provider adapter,
or Dedicated Server has been deployed.
