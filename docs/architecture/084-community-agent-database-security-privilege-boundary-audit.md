# Community Agent Database Security & Privilege Boundary Audit

**Status:** Source-backed audit; deployment privilege verification remains open.  
**Backend branch:** fix/community-agent-owner-api.  
**Related audits:** 055–056, 067–069, 076–083.  
**Database target:** PostgreSQL 19.  
**Execution boundary:** no database connection, role inspection, SQL execution, migration, runtime change, CI run or deployment was performed. This document does not certify production database security.

## 1. Executive conclusion

The inspected Community Agent migrations define tables, constraints, indexes and append-only triggers, but do not establish a complete least-privilege PostgreSQL role model.

The reviewed migration set contains no explicit CREATE ROLE, GRANT, REVOKE, ALTER DEFAULT PRIVILEGES or row-level security policy declarations. The runtime Store receives a PostgreSQL Pool supplied by application composition; the actual connection role and effective privileges were not verified.

Therefore:
- append-only triggers are defense in depth, not proof that runtime cannot disable them;
- application owner checks are not a substitute for database privilege boundaries;
- no RLS policy is demonstrated by the reviewed migrations;
- the Agent should remain an HTTPS client and must never receive database credentials;
- deployment role separation is a release blocker until verified against actual PostgreSQL catalogs and deployment configuration.

This is a source-audit finding, not proof that deployment automation has no separate role provisioning or that production is compromised.

## 2. Evidence reviewed

Current Backend branch fix/community-agent-owner-api:
- migrations 055, 056, 067, 068 and 069;
- src/migration-runner.ts;
- src/postgres-community-agent-store.ts;
- src/community-agent-http-handler.ts.

Verified behavior:
- 055 creates pairing challenges, community servers, server-scoped credentials, commands and server audit events.
- 056 creates process-generation history, command generation columns and rate-limit buckets.
- 067 extends the rate-limit action constraint.
- 068 creates credential-rotation idempotency and an append-only trigger for server audit events.
- 069 creates enrollment-recovery idempotency and an append-only trigger for enrollment recovery rows.
- The migration runner accepts a supplied pg Pool, creates public.schema_migrations in up mode, takes a PostgreSQL advisory lock, validates applied migration names/checksums and executes each pending migration transactionally.

Not inspected or verified:
- live PostgreSQL roles, memberships, ownership, ACLs, default privileges, pg_hba.conf, TLS or network policy;
- actual DATABASE_URL value or secret source;
- production/container/systemd environment and role mapping;
- backup/restore role privileges;
- whether deployed environments use a separate migration credential;
- all SQL functions, views, triggers and grants outside the reviewed Community Agent migration set.

## 3. Current privilege-boundary findings

### 3.1 No explicit role boundary in the inspected migrations

The reviewed Community Agent migrations contain no role creation, grants, revokes, default-privilege changes or RLS policies.

The migrations do not by themselves establish:
- a non-owner runtime role;
- a migration-only DDL role;
- least-privilege table permissions;
- sequence privileges for identity-backed audit rows;
- protected ownership of trigger functions and tables;
- a read-only operational role.

This does not prove deployment automation lacks separate provisioning.

### 3.2 Runtime connection identity is not proven

PostgresCommunityAgentStore receives a Pool. The inspected Store does not select or switch a database role itself. Effective privileges depend on the connection configuration supplied by application composition and deployment.

It is not confirmed whether the API runs as a dedicated non-owner role, migration/table owner, superuser or a broadly privileged role.

**Release blocker:** verify current_user, session_user, role memberships and effective table/function privileges using the actual runtime connection in each environment. Never include passwords or connection strings in audit artifacts.

### 3.3 Append-only triggers are not a complete privilege boundary

Migration 068 installs a statement-level BEFORE UPDATE OR DELETE OR TRUNCATE trigger on community_server_audit_events. Migration 069 installs the equivalent trigger on community_agent_enrollment_requests. Their functions raise SQLSTATE 55000.

This blocks ordinary mutation statements while triggers remain enabled. A sufficiently privileged table owner or superuser can alter/drop triggers, alter functions, change ownership or otherwise bypass the intended boundary.

Required:
- runtime role must not own protected tables or trigger functions;
- runtime role must not have DDL, TRIGGER, ownership-transfer or superuser capability;
- runtime role must not be able to set session_replication_role to bypass ordinary triggers;
- only a tightly controlled migration identity may alter protected objects;
- test append-only behavior using the actual runtime role.

### 3.4 No RLS evidence

No ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY or CREATE POLICY statement was found in the reviewed Community Agent migrations.

Current owner isolation is implemented through Backend SQL predicates and transaction locking. Owner operations scope server selection by authenticated ownerAccountId; Agent operations authenticate a bearer credential and resolve it to a server/credential identity before Store methods run.

This can be a valid application-level model, but it is not database-enforced tenant isolation. RLS may add defense in depth, but requires a separate design for connection pooling, transaction-local identity context, background workers, SECURITY DEFINER functions and owner bypass semantics.

### 3.5 Agent-to-database boundary

The reviewed Agent protocol is HTTPS-based and Backend owns PostgreSQL access. The Agent must never receive:
- PostgreSQL hostname or connection string;
- database username/password;
- migration credentials;
- direct database network access;
- backup or database administrator credentials.

Only Backend API components should authenticate Agent requests and perform scoped database operations. Community game-server processes should not inherit Backend database credentials.

No live Agent host or firewall was inspected. This is a target invariant, not a verified deployment fact.

## 4. Required PostgreSQL role model

Names below are illustrative target roles, not claims that they exist.

### 4.1 Migration owner

A non-login or tightly controlled role owns application schema objects and migration-created tables/functions.
- No application service connects as this role.
- No Agent or game-server process receives its credentials.
- DDL is limited to controlled migration execution.
- Membership is restricted and audited.

### 4.2 Migration executor

A dedicated deployment identity executes schema changes under the approved migration-owner role.
- Not used by API requests or background workers.
- Credentials are available only to migration execution.
- Existing advisory locking and checksum validation remain mandatory.
- Credentials are not copied into application environment files.

Whether this is a login role that can SET ROLE to a non-login owner is a deployment decision. The migration runner does not itself prove this separation.

### 4.3 Application runtime role

A dedicated non-superuser, non-owner login role is used by Backend API and worker processes.

Grant only the required CONNECT, schema USAGE, table operations, sequence privileges and EXECUTE on explicitly approved functions.

It must not have:
- SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS;
- ownership of application schemas, tables, sequences or functions;
- CREATE on application schemas;
- TRIGGER or DDL privileges;
- permission to alter/drop protected audit triggers or functions;
- permission to modify schema_migrations;
- broad access to unrelated game, billing, authentication or official matchmaking tables without a traced requirement.

The exact table/action matrix must be derived from every SQL call site before grants are authored. Do not use blanket GRANT ALL ON ALL TABLES.

### 4.4 Read-only operator role

A separate operational role may read approved health and diagnostic views.
- No write or DDL privileges.
- No raw pairing codes, bearer tokens, token digests, private keys or session secrets.
- Sensitive fields should be masked or omitted.
- Access is logged and restricted.

### 4.5 Backup/restore role

Backup and restore privileges are isolated from API runtime. Restore occurs only in controlled maintenance. Backup access does not imply application write privileges.

## 5. Community Agent privilege matrix to implement

This is a review target, not a verified grant list.

| Object group | API runtime | Migration executor | Read-only operator |
|---|---|---|---|
| Pairing challenges | scoped SELECT/INSERT/UPDATE | DDL/owner | approved masked read |
| Community servers | scoped SELECT/INSERT/UPDATE | DDL/owner | approved read |
| Agent credentials | scoped SELECT/INSERT/UPDATE | DDL/owner | no digest by default |
| Commands | scoped SELECT/INSERT/UPDATE | DDL/owner | approved read |
| Server audit events | INSERT and required SELECT only | DDL/owner | SELECT |
| Process generations | scoped SELECT/INSERT/UPDATE | DDL/owner | approved read |
| Rate-limit buckets | SELECT/INSERT/UPDATE and bounded DELETE | DDL/owner | aggregate-only read |
| Enrollment recovery | SELECT/INSERT only | DDL/owner | no digest by default |
| Credential rotation requests | SELECT/INSERT only unless code proves otherwise | DDL/owner | no digest by default |
| schema_migrations | no normal runtime access | migration process only | status view only |

Important:
- Table grants do not encode row ownership. Application predicates and optionally RLS still enforce tenant scope.
- Sequence privileges must be checked separately for identity-backed audit IDs.
- INSERT on audit tables must not imply UPDATE, DELETE or TRUNCATE.
- Rate-limit cleanup DELETE must be bounded and tied to a specific maintenance path.
- Enrollment and rotation rows are immutable by trigger and should also lack runtime UPDATE/DELETE/TRUNCATE privileges.

## 6. Table-specific security observations

### Pairing challenges

Only a digest is stored, but raw pairing code is returned to the owner once. Keep it out of logs, traces, analytics and error messages. Owner scope derives from authenticated session state, never caller-supplied account ID.

### Credentials

Only SHA-256 token digests are stored. Runtime SELECT is needed for authentication, but digest fields must not be exposed through generic diagnostics. Digests remain sensitive authentication material.

### Commands

Command parameters are JSONB and can contain operational instructions. Enforce operation allowlists and parameter schemas in Backend code. Database access must not become an arbitrary command-execution channel.

### Server audit events

Append-only triggers block ordinary mutation statements. Runtime grants should omit UPDATE, DELETE, TRUNCATE and trigger/DDL privileges.

If a SECURITY DEFINER function is introduced, pin a safe search_path, schema-qualify references, revoke PUBLIC execute, validate arguments and test owner/privilege behavior. Do not introduce it merely to avoid designing grants.

### Enrollment and rotation idempotency

These rows bind idempotency keys to digests and resulting identities. Runtime needs narrow reads and inserts, not permission to rewrite old bindings. Trigger protections and table ACLs should both enforce immutability.

### Rate-limit buckets

Rate-limit rows are mutable. Restrict scope/action values and enforce bounded retention. Prevent attacker-controlled unbounded scope hashes or action cardinality. Maintenance should not require superuser or table ownership.

## 7. RLS decision

Do not add RLS until a separate design proves:
- how account/installation identity is set transaction-locally for every transaction;
- how connection-pool reuse prevents identity leakage;
- how owner and Agent operations receive different scoped context;
- how workers and maintenance jobs operate;
- whether table owners bypass policies and whether FORCE ROW LEVEL SECURITY is required;
- how migrations, tests, backups and support tooling behave;
- how policies interact with triggers and SECURITY DEFINER functions.

If selected, use SET LOCAL inside an explicit transaction, not persistent session-level settings on pooled connections. Missing/invalid context must fail closed. Reuse one pooled connection across two owners in tests and prove no context bleed.

RLS is defense in depth; it does not replace API authorization or safe role grants.

## 8. Migration-runner security requirements

The inspected runner accepts a supplied Pool, reads public.schema_migrations, uses a fixed advisory-lock key, validates migration names/versions/checksums and runs pending SQL transactionally.

Requirements:
1. Only migration executor may run mode up.
2. Runtime API startup must not automatically run migrations.
3. Status/plan should use read-only ledger permissions where practical.
4. Migration executor must not be exposed through public HTTP routes or Agent commands.
5. Migration identity must not be used by API or workers.
6. Schema and SQL must be reviewed before execution.
7. Lock wait and statement/lock timeouts need deployment policy.
8. Verify schema_migrations ownership and grants; runtime must not rewrite history.
9. Advisory lock serializes cooperating runner instances only; it does not protect against manual DDL or another runner using a different lock.
10. schema_migrations creation in up mode must use migration-owner privileges, not runtime superuser access.

## 9. Deployment and network boundaries

Target requirements:
- PostgreSQL accepts connections only from approved Backend, migration and backup network paths.
- Agent VPS and game-server process networks cannot connect directly to PostgreSQL.
- TLS is enforced across untrusted networks.
- Credentials use a secret-delivery mechanism, not source files, images, logs or command-line arguments.
- API runtime and migration executor use different credentials.
- Development, CI, staging and production use distinct credentials and isolated databases.
- pg_hba.conf, firewall rules and VPS/network policy are reviewed together.

No live host, firewall, TLS, pg_hba.conf or secret manager was inspected. These are acceptance requirements, not claims about current deployment.

## 10. Required verification plan

### Read-only role/catalog inspection

For each environment, capture a sanitized report of:
- current_user and session_user from the actual API Pool;
- role attributes and memberships;
- schema/table/sequence/function ownership;
- effective table privileges and default privileges;
- trigger enabled state and trigger-function ownership;
- RLS enabled/forced flags and policy definitions;
- PUBLIC grants;
- database CONNECT and schema CREATE privileges;
- network/TLS connection settings.

Never include passwords, connection URIs, private keys, pairing codes or bearer tokens.

### Negative privilege tests

Run using the actual runtime role:
- cannot CREATE/ALTER/DROP tables or schemas;
- cannot CREATE/DROP/ALTER triggers;
- cannot disable append-only triggers;
- cannot UPDATE/DELETE/TRUNCATE audit events;
- cannot UPDATE/DELETE/TRUNCATE enrollment recovery rows;
- cannot UPDATE/DELETE/TRUNCATE credential rotation idempotency rows;
- cannot alter schema_migrations;
- cannot SET ROLE to migration owner or superuser;
- cannot read unrelated protected application tables;
- cannot connect from Agent/game-server network.

### Positive least-privilege tests

- owner pairing creation and redemption succeed;
- Agent authentication reads credential digest and validates revocation;
- heartbeat/poll/ACK/result transactions succeed;
- owner command and credential rotate/revoke succeed;
- audit INSERT succeeds and mutation fails;
- enrollment/rotation idempotency replay works;
- rate-limit consume and bounded cleanup work;
- identity-backed audit insertion works with only required sequence privileges;
- maintenance and backup use their separate roles.

### Abuse and isolation tests

- owner A cannot access owner B server through ID substitution;
- installation A cannot operate unattached child B;
- stale/revoked credential cannot update server state;
- SQL errors and permission failures do not leak secrets;
- pooled connection reuse does not leak tenant context if RLS is introduced;
- role membership changes do not silently broaden runtime privileges.

## 11. Implementation gates

Before writing grants or changing deployment:
1. Inspect complete Backend application composition and identify every Pool configuration.
2. Trace every SQL statement by runtime component and classify required operations.
3. Inspect deployment workflows, systemd/container units and secret injection without exposing values.
4. Obtain read-only catalog snapshots from every supported database.
5. Decide role names, ownership and migration execution mechanism.
6. Decide whether RLS is needed; do not assume it is mandatory.
7. Specify backup/restore and read-only operator access separately.
8. Write least-privilege grants tied to concrete query call sites.
9. Add disposable PostgreSQL 19 tests that run as the actual runtime role.
10. Verify upgrade and rollback behavior with existing migration history.

Do not add broad grants or change ownership based only on this audit. Required privileges cannot be safely enumerated until all SQL call sites and deployment roles are mapped.

## 12. Findings classification

**Confirmed from reviewed source:**
- Community Agent migrations 055–069 define schema objects and constraints but contain no explicit role/grant/revoke or RLS policy setup.
- Append-only triggers are installed for server audit events and enrollment recovery rows.
- Trigger functions reject UPDATE/DELETE/TRUNCATE statements.
- Store uses an injected PostgreSQL Pool.
- Migration runner uses that supplied Pool and performs schema DDL in up mode.
- Current Agent API uses bearer credential authentication; DPoP v2 remains a design proposal.

**Not confirmed:**
- actual runtime database role or privileges;
- whether production API uses migration owner or superuser;
- whether deployment automation separately provisions least-privilege roles;
- whether RLS exists outside reviewed migrations;
- network isolation, TLS, firewall and secret delivery;
- backup/operator role boundaries;
- production trigger state or privilege behavior.

**Risk rating: High until actual deployed role boundary is verified.** This reflects missing verification and absence of explicit role grants in the inspected migration set; it is not evidence of a confirmed production compromise.

No code, migration, test, build, CI, database or deployment changes were performed.

## 13. References

- PostgreSQL 19 privileges: https://www.postgresql.org/docs/19/ddl-priv.html
- PostgreSQL 19 role attributes: https://www.postgresql.org/docs/19/role-attributes.html
- PostgreSQL 19 row security policies: https://www.postgresql.org/docs/19/ddl-rowsecurity.html
- PostgreSQL 19 GRANT: https://www.postgresql.org/docs/19/sql-grant.html
- PostgreSQL 19 ALTER DEFAULT PRIVILEGES: https://www.postgresql.org/docs/19/sql-alterdefaultprivileges.html
- PostgreSQL 19 CREATE TRIGGER: https://www.postgresql.org/docs/19/sql-createtrigger.html
- migrations/055_community_agent_control_plane.sql
- migrations/056_community_agent_fencing_and_rate_limits.sql
- migrations/068_community_agent_credential_lifecycle.sql
- migrations/069_community_agent_enrollment_recovery.sql
- src/migration-runner.ts
- src/postgres-community-agent-store.ts
- src/community-agent-http-handler.ts
