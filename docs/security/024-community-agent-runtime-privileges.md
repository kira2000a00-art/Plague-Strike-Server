# Community Agent PostgreSQL runtime privileges

Status: **grant fragment and catalog verifier added on this branch; effective permissions remain unverified**.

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
| `community_agent_credential_rotation_requests` | SELECT, INSERT | Idempotent credential-rotation records; per-server lock serializes writers, so row-level UPDATE lock is unnecessary |
| `community_agent_enrollment_requests` | SELECT, INSERT | Digest-only enrollment recovery records; transaction advisory lock serializes retries by idempotency key |

The identity sequence for `community_server_audit_events.event_id` also needs the minimum sequence privilege required by PostgreSQL for inserts that use its identity default (normally `USAGE`). Verify the actual sequence name from the migrated database rather than assuming it.

## Explicitly not required by the API role

- DELETE, TRUNCATE, REFERENCES or TRIGGER on any Community Agent table.
- UPDATE or DELETE on `community_server_audit_events`.
- UPDATE or DELETE on `community_agent_credential_rotation_requests` or `community_agent_enrollment_requests`.
- CREATE on schema `public`, database CREATE, CREATEROLE, SUPERUSER, BYPASSRLS or membership in unrelated runtime roles.

The append-only audit and enrollment-recovery triggers are defense in depth, not a replacement for privilege isolation. In particular, the API login must not receive TRUNCATE or TRIGGER privileges.

## Deployment and verification gap

This branch now contains `ops/postgres/community-agent-runtime-grants.sql` and `ops/postgres/verify-community-agent-runtime-grants.sql`. The grant fragment requires the canonical `psz_runtime_api` role to exist and the complete Community Agent schema to be applied. It intentionally does not create login roles, role memberships, or replace the canonical role-management script. A different historical branch contains a broader role model, but its allow-list predates the current Community Agent objects and cannot be copied as-is without reconciling its complete migration/schema baseline.

The existing owner PostgreSQL integration test creates its schema and runs migrations using the test connection. It does not switch to a restricted API login, so it does not verify this privilege matrix.

Before deployment, reconcile the fragment into the canonical role-management script, integrate the catalog verifier into the restricted-login CI test, and run it against PostgreSQL 19 after applying the reconciled migrations. The SQL verifier checks effective table/sequence privileges (including inherited grants), requires the audit and enrollment append-only triggers, rejects DELETE/TRUNCATE/REFERENCES/TRIGGER across the Community Agent tables, and rejects UPDATE/DELETE on rotation and enrollment recovery records. It also switches to `psz_runtime_api` inside a rollback-only transaction and exercises representative INSERT/UPDATE operations plus audit-sequence usage and denied audit/rotation/enrollment-record mutations. It is a database-admin-run smoke test, not yet wired into CI and not a full HTTP/API test through a restricted login. The rotation Store read no longer requests `FOR UPDATE` on the append-only rotation table: the server row lock already serializes rotations for one server. CI runs associated with the recent commits report failure with empty job-step metadata and unavailable logs; no test result can be attributed to these SQL files. Production runtime permissions remain **unverified**.

## Related concurrency review

The inspected Store methods use the same lock order for command lifecycle and credential changes: server row first, then credential validation, then command row. Poll, ACK and Result follow that order; revoke/rotate lock the server before changing credentials and cancelling commands. Late ACK/Result requests using a revoked credential fail closed. The current tests cover cancellation and rejection of late requests, but a live PostgreSQL concurrency test still needs to run in CI.
