# Community Agent Backend SQL Access & Query Authorization Audit

**Status:** Source-backed static audit of current Backend branch.  
**Branch:** fix/community-agent-owner-api.  
**Database target:** PostgreSQL 19.  
**Execution boundary:** No tests, build, CI, database connection, role inspection, migration, deployment or runtime changes were performed.

## 1. Executive summary

The Backend uses a centralized PostgreSQL Store and keeps the Agent on an HTTPS API boundary. Owner authorization is generally derived from authenticated session state and repeated in SQL through owner_account_id predicates. Agent operations resolve a bearer credential to a server/credential identity, then scope heartbeat, poll, ACK and result operations to that identity and the current process generation.

**Immediate source-level integration defect:** src/community-agent-http-handler.ts calls dependencies.store.insertPairingChallenge(...), but the reviewed PostgresCommunityAgentStore class has no insertPairingChallenge method. The fetched class contains 892 lines and its complete method inventory does not contain this method. Unless an unreviewed type augmentation or alternate implementation changes the declared dependency type, this is a TypeScript contract/build blocker and pairing challenge persistence has no implementation in this Store source. Verify with typecheck before treating the privilege matrix as implementation-ready.

Other conclusions:
- Reviewed Store SQL uses parameterized values.
- Owner account IDs are passed from authenticated session state, not accepted from request bodies.
- Owner-scoped detail, command, revoke and rotate queries include server ID and owner_account_id.
- Agent operations are child-server and credential scoped; generation fencing is checked for heartbeat, poll, ACK and result.
- Runtime requires SELECT/INSERT/UPDATE across lifecycle tables, audit INSERT and rate-limit upsert. Enrollment/rotation idempotency tables should remain read/insert only.
- Exact runtime role cannot be finalized because application composition and deployment Pool configuration were not inspected, and no live role/catalog snapshot exists.
- Current API is v1 bearer/one-server-per-credential. Multi-child installation/DPoP remains future architecture.

## 2. Evidence inspected

Fetched from kira2000a00-art/Plague-Strike-Server, branch fix/community-agent-owner-api:
- src/postgres-community-agent-store.ts (892 lines; blob 8c001baaecf29950645c469c47c6ff877e393ef4)
- src/community-agent-http-handler.ts
- src/community-server-owner-http-handler.ts
- src/postgres-maintenance.ts
- src/maintenance.ts
- migrations 055, 056, 067, 068 and 069 in audit 084 source review.

Store method inventory:
- redeemPairingChallenge
- authenticateAgent
- heartbeat
- pollCommand
- acknowledgeCommand
- reportCommandResult
- listOwnedServers
- getOwnedServer
- cancelCommandsForCredentialChange (private helper)
- revokeOwnedAgentCredential
- rotateOwnedAgentCredential
- consumeRateLimit
- createOwnerCommand

createPairingCode is local cryptographic generation and performs no SQL.

Not inspected: complete application composition/root wiring, all deployment manifests and secrets, live PostgreSQL ACLs, other non-Agent SQL consumers, actual role credentials.

## 3. SQL access inventory

### 3.1 Pairing and enrollment

redeemPairingChallenge:
- Begins a transaction.
- Takes a transaction-scoped advisory lock keyed by enrollment idempotency key.
- Reads enrollment request, community server and credential state to recover an exact retry.
- Locks a valid, unconsumed, unrevoked, unexpired pairing challenge FOR UPDATE.
- Inserts community_servers using account ID and server label read from the locked challenge.
- Inserts community_agent_credentials containing token digest only.
- Marks the challenge consumed.
- Inserts immutable community_agent_enrollment_requests binding the idempotency tuple.
- Inserts community_server_audit_events enrollment event.
- Commits atomically.

Authorization:
- Agent does not submit owner account ID. Ownership is derived from community_agent_pairing_challenges.account_id.
- Challenge digest, expiry and one-time state are checked in SQL.
- Idempotency key is serialized before lookup.
- Enrollment recovery row binds request digest and resulting server/credential identities.

Privilege needs: SELECT/INSERT on enrollment/server/credential/audit tables; SELECT/UPDATE on pairing challenges; required advisory-lock function execution. Enrollment recovery must not be updated/deleted by runtime.

Missing insertPairingChallenge:
- Agent handler calls dependencies.store.insertPairingChallenge(...) when owner creates a pairing challenge.
- Fetched Store class does not declare this method.
- No method in the inspected Store inserts into community_agent_pairing_challenges.
- Handler dependency is typed as PostgresCommunityAgentStore, not a generic interface shown to supply an alternate implementation.
- This should fail TypeScript checking unless a declaration/augmentation not found in inspected files exists. It also means SQL privilege requirements for pairing-challenge creation cannot be tied to a Store implementation yet.
- Follow-up: inspect typecheck and reconcile API/Store contract; do not assume an implementation.

### 3.2 Agent authentication

authenticateAgent:
- Validates token format in application code.
- Hashes the exact bearer token.
- Executes one UPDATE ... FROM statement on community_agent_credentials, setting last_used_at.
- Returns community_server_id and credential_id only when digest matches, credential is not revoked and parent server is not revoked.

Privilege needs: SELECT and UPDATE on community_agent_credentials; SELECT on community_servers.

Security note: this is a write operation on every successful authentication, not a read-only lookup. A runtime role limited to SELECT would break Agent authentication. Credential digest must not be exposed through diagnostics.

### 3.3 Heartbeat

heartbeat:
- Begins transaction.
- Locks target community_servers row through a join to matching active credential.
- Rechecks credential state in a fresh statement after acquiring server lock.
- Reads generation history to reject a retired generation.
- Updates/retires/inserts community_agent_process_generations.
- Updates server heartbeat, generation, state and telemetry.
- Commits.

Privilege needs:
- SELECT/UPDATE on community_servers;
- SELECT/INSERT/UPDATE on community_agent_process_generations;
- SELECT on community_agent_credentials.

Authorization:
- server and credential IDs come from authenticated Agent identity, not heartbeat body.
- Active credential and non-revoked server are checked.
- Parent server lock serializes generation changes and heartbeat updates.
- Incoming generation and sequence are validated in application code and against DB state.

### 3.4 Command polling

pollCommand:
- Begins transaction.
- Locks server row through matching active credential.
- Rechecks credential after server lock.
- Checks process generation against current server generation.
- Expires overdue queued commands for that child server.
- Selects oldest eligible queued command for the same community_server_id, FOR UPDATE SKIP LOCKED.
- Updates command to delivered and binds delivered process generation.
- Commits before returning command.

Privilege needs:
- SELECT on community_servers and community_agent_credentials;
- SELECT/UPDATE on community_server_commands.

Authorization:
- Server and credential IDs are taken from authenticated Agent identity.
- Command query is scoped by community_server_id.
- Current process generation is checked before delivery.
- Poll cannot select commands for another server by supplying a different ID in the body.

Reliability caveat: current branch has no delivery lease/redelivery. A lost poll response can strand a command already marked delivered. This is not an authorization bypass.

### 3.5 Command acknowledgement

acknowledgeCommand:
- Begins transaction.
- Locks server first, then rechecks active credential.
- Expires addressed command if overdue.
- Reads command only within authenticated server scope.
- Checks delivered process generation.
- Enforces delivered to accepted/rejected transition.
- Updates command and inserts audit event in same transaction.

Privilege needs:
- SELECT on server and credential tables;
- SELECT/UPDATE on command table;
- INSERT on audit table.

Authorization:
- Lock order is server, credential check, command.
- Command ID from URL is not sufficient; Store query also scopes it to authenticated communityServerId.
- processGeneration must match command delivered generation.
- State transition is validated against persisted state.

### 3.6 Command result

reportCommandResult:
- Uses same server-first lock and active credential recheck.
- Expires overdue addressed command.
- Reads command within server scope.
- Checks delivered process generation.
- Allows running only from accepted; terminal succeeded/failed from accepted or running.
- Updates result fields and inserts audit event atomically.

Privilege needs:
- SELECT on server and credential tables;
- SELECT/UPDATE on command table;
- INSERT on audit table.

Authorization:
- Authenticated server/credential identity is passed separately from untrusted request body.
- URL command ID is constrained by server ID in Store SQL.
- Generation and transition state are checked against DB state.

### 3.7 Owner list and detail

listOwnedServers:
- SELECT from community_servers.
- Predicate owner_account_id = authenticated account ID and revoked_at IS NULL.
- Ordered and limited to at most 100 rows.
- No credential digest is returned.
- Privilege: SELECT on community_servers.

getOwnedServer:
- SELECT from community_servers, with credential status derived through EXISTS against community_agent_credentials.
- Predicate includes both server ID and owner_account_id.
- Returns operational metadata and coarse credential status, not token digest.
- Privilege: SELECT on community_servers and community_agent_credentials.

Observation: list excludes revoked servers; detail does not. Detail can return a revoked server to its owner. Confirm whether this is intended and test it. It is not cross-owner access because owner predicate remains present.

### 3.8 Owner credential revoke

revokeOwnedAgentCredential:
- Begins transaction.
- Locks a non-revoked server only when both server ID and authenticated owner_account_id match.
- Revokes active credential rows.
- Cancels active child commands through private helper.
- Inserts per-command audit events and credential-revoked event.
- Commits atomically.

Privilege needs:
- SELECT/UPDATE on community_servers;
- SELECT/UPDATE on community_agent_credentials;
- SELECT/UPDATE on community_server_commands;
- INSERT on community_server_audit_events.

Authorization:
- Account ID comes from authenticated session.
- Server row is locked before credential and command changes.
- Cancellation helper relies on caller holding parent server lock.
- Audit outcome distinguishes queued (not_started) from delivered/accepted/running (execution_unknown).

### 3.9 Owner credential rotate

rotateOwnedAgentCredential:
- Locks server using server ID and authenticated owner ID.
- Reads rotation idempotency row and associated credential state.
- Exact retry returns existing credential identity; changed token under same key conflicts.
- Revokes old credentials, cancels active commands, inserts new credential digest, inserts immutable rotation request and audit event.
- Commits atomically.

Privilege needs:
- SELECT/UPDATE on community_servers;
- SELECT/UPDATE/INSERT on community_agent_credentials;
- SELECT/UPDATE on community_server_commands;
- SELECT/INSERT on community_agent_credential_rotation_requests;
- INSERT on community_server_audit_events.

The Store deliberately avoids SELECT FOR UPDATE on append-only rotation table because server row lock serializes rotations and runtime should not need UPDATE privilege on that table. Preserve unless concurrency tests demonstrate otherwise.

### 3.10 Rate limiting

consumeRateLimit:
- Hashes scope value with server-side pepper.
- Uses a single INSERT ... ON CONFLICT DO UPDATE against community_agent_rate_limit_buckets.
- Returns whether incremented request count is within maximum.

Privilege needs: SELECT/INSERT/UPDATE on community_agent_rate_limit_buckets. Store method has no DELETE. Cleanup should be separate bounded maintenance and not granted to API runtime without a concrete requirement.

### 3.11 Owner command creation

createOwnerCommand:
- Validates operation and parameters; server.update is disabled.
- Begins transaction.
- Locks server using server ID and authenticated owner ID.
- Reads prior command by server ID and idempotency key.
- Exact operation/parameters retry returns existing command; changed payload conflicts.
- Inserts queued command and audit event atomically.

Privilege needs:
- SELECT on community_servers;
- SELECT/INSERT on community_server_commands;
- INSERT on community_server_audit_events.

Authorization:
- Handler passes session.accountId, never body-supplied owner ID.
- Server owner predicate is repeated in SQL.
- Idempotency lookup is server-scoped.
- Operation/parameter allowlist is enforced before SQL.

## 4. HTTP authorization boundary

### Owner handler

The owner handler:
- accepts known routes and methods;
- requires HTTPS and configured exact HTTPS origins;
- authenticates session through injected authenticator;
- validates account ID;
- requires CSRF validation for cookie transport on state-changing operations;
- derives owner account ID from session.accountId;
- validates request shape, idempotency key and bounded list limit;
- applies account/client rate limits;
- passes authenticated account ID and route server ID to Store methods.

No owner route accepts ownerAccountId in request JSON. SQL Store repeats ownership predicate, which is the persistence-layer authorization boundary.

### Agent handler

The Agent handler:
- requires HTTPS and POST;
- parses Bearer credential and calls Store authentication;
- derives communityServerId and credentialId from credential lookup;
- passes this trusted identity into heartbeat/poll/ACK/result;
- does not accept communityServerId or credentialId from Agent request body;
- applies credential-scoped rate limits.

Current Agent protocol is v1 bearer auth. It is not DPoP and does not yet represent one installation attached to multiple child servers.

## 5. SQL parameterization and dynamic SQL

Reviewed Store SQL uses parameter placeholders for caller-controlled values. No concatenation of request values into SQL identifiers or predicates was found in the reviewed Store operations.

postgres-maintenance.ts constructs SQL using a static in-source task allowlist for table names and predicates; batch size is parameterized. These identifiers are not caller-controlled. The maintenance CLI requires explicit --dry-run or --apply and creates a Pool from DATABASE_URL; effective role depends on environment configuration.

Do not generalize this finding to every SQL query in the repository; this audit scope is Community Agent Store and directly inspected handlers.

## 6. Least-privilege matrix derived from current call sites

This is the minimum operation matrix suggested by reviewed Store call sites, not an executable GRANT script. Verify all constraints, foreign keys, identity sequences and other application SQL before deployment.

| Table | Runtime operations evidenced | Notes |
|---|---|---|
| community_agent_pairing_challenges | SELECT, UPDATE; INSERT pending verification | Handler references missing insertPairingChallenge |
| community_servers | SELECT, INSERT, UPDATE | Owner-scoped predicates; Agent heartbeat writes state |
| community_agent_credentials | SELECT, INSERT, UPDATE | Authentication updates last_used_at |
| community_agent_enrollment_requests | SELECT, INSERT | Append-only; no runtime UPDATE/DELETE |
| community_agent_credential_rotation_requests | SELECT, INSERT | Append-only; no runtime UPDATE/DELETE |
| community_agent_process_generations | SELECT, INSERT, UPDATE | Generation history |
| community_server_commands | SELECT, INSERT, UPDATE | Poll/ACK/result/expiry/cancellation |
| community_server_audit_events | INSERT | Read not used by reviewed Store methods |
| community_agent_rate_limit_buckets | INSERT, UPDATE; RETURNING result | No direct cleanup DELETE in Store |
| schema_migrations | none in normal Store methods | Migration-only access |

Notes:
- INSERT ... ON CONFLICT DO UPDATE requires suitable INSERT and UPDATE rights; verify exact PostgreSQL privilege behavior for the statement.
- Identity sequence privileges must be checked for audit event IDs.
- Foreign-key checks and trigger behavior must be tested with PostgreSQL 19 runtime-role integration tests.
- Avoid granting DELETE to runtime unless a concrete query path requires it.
- Owner-scoped predicates are not RLS and do not protect against arbitrary SQL injection or compromised runtime role.

## 7. Findings and risks

### F-085-01 — Pairing challenge Store method mismatch
**Severity:** High / build-contract blocker.  
Handler calls insertPairingChallenge, but fetched Store class does not define it. Verify with typecheck and reconcile. Do not invent grants for a method whose implementation is absent.

### F-085-02 — Runtime authorization is application-enforced
**Severity:** High defense-in-depth consideration.  
Owner isolation relies on session-derived account ID and SQL predicates. Agent isolation relies on bearer-to-identity lookup and child-server predicates. No RLS is shown in reviewed migrations. This is current architecture, but must be reflected in role design and tests.

### F-085-03 — Runtime writes on authentication path
**Severity:** Medium.  
authenticateAgent updates last_used_at. A read-only credential lookup role is insufficient. Consider column-level grants if viable.

### F-085-04 — Append-only rows should be insert/read only
**Severity:** Medium.  
Enrollment and rotation idempotency are read/insert in Store. Runtime UPDATE/DELETE/TRUNCATE should remain unavailable alongside trigger protection.

### F-085-05 — Audit insertion only in reviewed Store paths
**Severity:** Medium.  
Reviewed Store writes audit events but does not read them. Runtime may be restricted to INSERT, subject to FK and identity-sequence verification. Operator read access should not automatically be part of API role.

### F-085-06 — Owner detail/list revoked-state asymmetry
**Severity:** Low / product semantics.  
List filters revoked servers; detail does not. Confirm expected behavior and test.

### F-085-07 — No installation-level child authorization in v1
**Severity:** Architectural limitation, not current cross-server bug.  
Current identity maps one bearer credential to one community server. Installation-parent and child-attachment authorization belong to future v2 and are not implemented.

### F-085-08 — Deployment role and Pool mapping unverified
**Severity:** High release gate.  
Store receives a Pool. This audit did not trace complete composition/deployment configuration or inspect live current_user/session_user and ACLs. Matrix is code-derived, not proof of deployed privileges.

## 8. Required tests before grants are finalized

1. Typecheck must prove pairing handler/Store contract is valid; add a test that pairing challenge persistence is durable and owner-bound.
2. Run PostgreSQL 19 integration suite using dedicated non-owner runtime role, not table owner/superuser.
3. Verify positive permissions for each Store method in Section 3.
4. Verify runtime cannot mutate enrollment/rotation idempotency rows or audit events.
5. Verify runtime cannot CREATE/ALTER/DROP schema objects or alter/disable triggers.
6. Verify runtime cannot access schema_migrations.
7. Verify owner A cannot list/detail/command/revoke/rotate owner B server by ID substitution.
8. Verify Agent credential A cannot heartbeat/poll/ACK/result against server B.
9. Verify stale/revoked credentials and stale process generations are rejected.
10. Verify command/audit transaction atomicity under injected failures.
11. Verify rate-limit upsert and maintenance cleanup under separate roles.
12. Verify no permission is accidentally required only because tests run as database owner.

Concurrency tests must use independent PostgreSQL connections and assert persisted final state, not only HTTP responses.

## 9. Recommended next steps

1. Resolve insertPairingChallenge mismatch and capture actual typecheck output.
2. Inspect complete application composition and identify every Pool/role configuration used by API, workers, migration runner and maintenance CLI.
3. Build query-to-table/action inventory for all non-Agent SQL consumers before applying a shared runtime role to whole application.
4. Confirm column-level grant viability for last_used_at, heartbeat fields and credential lifecycle updates.
5. Capture sanitized live PostgreSQL role/catalog snapshots.
6. Write role/grant migrations only after migration history reconciliation from audit 083.
7. Add PostgreSQL 19 integration tests under actual non-owner runtime role.
8. Keep RLS as separate explicit design decision; do not add automatically.

No code, migration, tests, build, CI, database, role, deployment or main changes were performed in this audit.

## 10. Source references

- src/postgres-community-agent-store.ts
- src/community-agent-http-handler.ts
- src/community-server-owner-http-handler.ts
- src/postgres-maintenance.ts
- src/maintenance.ts
- migrations/055_community_agent_control_plane.sql
- migrations/056_community_agent_fencing_and_rate_limits.sql
- migrations/067_community_agent_owner_command_rate_limit.sql
- migrations/068_community_agent_credential_lifecycle.sql
- migrations/069_community_agent_enrollment_recovery.sql
