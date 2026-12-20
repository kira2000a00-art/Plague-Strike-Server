# 057 — Process Bootstrap Worker PostgreSQL privileges

## Status

This document defines a least-privilege database access profile for the existing
`server-process-bootstrap-worker-main` process. The accompanying SQL is
an operator-applied grant script, not an application migration. It has not been
applied to any database and has not been validated against a live PostgreSQL
instance in this repository.

## Runtime identity

Use `psz_server_bootstrap` as a dedicated `NOLOGIN` privilege group role and
`psz_server_bootstrap_login` (or an equivalently restricted login) as its
credential-bearing member. The grant script requires the group role to be
`NOLOGIN`, non-privileged and `INHERIT`; every member must be a restricted
`LOGIN INHERIT` role and must not inherit any other role. Do not reuse the API,
provider-provisioning worker, migration owner, backup identity, or table owner.
Neither the group nor its login may be a superuser, database/schema owner, or
member of a role that has broader privileges.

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
2. Create `psz_server_bootstrap` as a NOLOGIN privilege group role and create
   a separate restricted LOGIN member, following `ops/postgres/README.md`.
3. Review inherited memberships and existing grants. PostgreSQL privileges are
   additive; this script cannot remove privileges inherited from other roles.
4. As the database owner, run
   `ops/postgres/psz-server-bootstrap-role-grants.sql` against the
   target database.
5. Set `DATABASE_URL` to the dedicated worker identity through the host's
   secret manager. Never copy API, migration-owner or provider-worker credentials.
6. Verify effective privileges using `has_table_privilege` and
   `has_column_privilege` before enabling the service.

The grant script expects the NOLOGIN group role and at least one restricted
LOGIN member to exist, and fails closed if role attributes, memberships,
ownership, or schema privileges are unsafe. It grants CONNECT to the current
database, USAGE on schema `public`, and revokes CREATE on that schema from
the worker role. If the application is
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


## Automated integration test

The PostgreSQL 19 CI job supplies both `DATABASE_URL` and
`DATABASE_ADMIN_URL` pointing at its disposable `psz_test` database. The
Process Bootstrap Worker integration test creates a temporary restricted
login, applies this grant script, and executes the complete fake-provider
bootstrap lifecycle through that login. It also asserts that unrelated
columns, writes to reference tables, queue deletion, and schema CREATE are
denied. The test refuses to run unless the admin connection targets a database
whose name ends in `_test`.

The test code and CI wiring are present, but the workflow has not been run in
this environment; passing status is not claimed.
