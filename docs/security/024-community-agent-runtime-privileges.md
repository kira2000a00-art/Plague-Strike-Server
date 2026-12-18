# Community Agent PostgreSQL runtime privileges

Status: **required deployment work; not yet implemented or verified on this branch**.

The current API runtime composes both the Community Agent endpoints and the owner-facing Community Server endpoints through one `PostgresCommunityAgentStore` and one PostgreSQL pool. The API login therefore needs the union of the operations below. Do not grant these privileges to a generic worker role.

## Required API-role privileges

| Object | Required privileges | Reason |
|---|---|---|
| `community_agent_pairing_challenges` | SELECT, INSERT, UPDATE | Create pairing challenges and atomically redeem them |
| `community_servers` | SELECT, INSERT, UPDATE | Enroll servers, read owner listings/details, update heartbeat telemetry |
| `community_agent_credentials` | SELECT, INSERT, UPDATE | Authenticate (updates `last_used_at`), rotate and revoke credentials |
| `community_agent_process_generations` | SELECT, INSERT, UPDATE | Heartbeat generation fencing and sequence tracking |
| `community_server_commands` | SELECT, INSERT, UPDATE | Queue, poll, acknowledge, report results, expire and cancel commands |
| `community_server_audit_events` | INSERT | Append enrollment, command and credential lifecycle audit events |
| `community_agent_rate_limit_buckets` | SELECT, INSERT, UPDATE | Atomic `INSERT ... ON CONFLICT DO UPDATE` rate limiting |
| `community_agent_credential_rotation_requests` | SELECT, INSERT | Idempotent credential-rotation records |

The identity sequence for `community_server_audit_events.event_id` also needs the minimum sequence privilege required by PostgreSQL for inserts that use its identity default (normally `USAGE`). Verify the actual sequence name from the migrated database rather than assuming it.

## Explicitly not required by the API role

- DELETE, TRUNCATE, REFERENCES or TRIGGER on any Community Agent table.
- UPDATE or DELETE on `community_server_audit_events`.
- UPDATE or DELETE on `community_agent_credential_rotation_requests`.
- CREATE on schema `public`, database CREATE, CREATEROLE, SUPERUSER, BYPASSRLS or membership in unrelated runtime roles.

The append-only audit trigger is defense in depth, not a replacement for privilege isolation. In particular, the API login must not receive TRUNCATE or TRIGGER privileges.

## Deployment and verification gap

At the audited branch head, the repository has no `ops/postgres/runtime-roles.sql` or runtime-role verifier. A different historical branch contains those files, but its role allow-list predates the current Community Agent objects and cannot be copied as-is without reconciling its complete migration/schema baseline.

The existing owner PostgreSQL integration test creates its schema and runs migrations using the test connection. It does not switch to a restricted API login, so it does not verify this privilege matrix.

Before deployment, add the grants to the canonical role-management script, update its least-privilege verifier to test both allowed and denied operations, and run that verifier against PostgreSQL 19 after applying the reconciled migrations. Until then, production runtime permissions are **unverified**.

## Related concurrency review

The inspected Store methods use the same lock order for command lifecycle and credential changes: server row first, then credential validation, then command row. Poll, ACK and Result follow that order; revoke/rotate lock the server before changing credentials and cancelling commands. Late ACK/Result requests using a revoked credential fail closed. The current tests cover cancellation and rejection of late requests, but a live PostgreSQL concurrency test still needs to run in CI.
