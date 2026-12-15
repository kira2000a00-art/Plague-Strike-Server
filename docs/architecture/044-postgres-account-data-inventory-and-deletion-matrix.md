# PostgreSQL account-data inventory and deletion matrix

Status: verified schema inventory and implementation-planning document. This document records what the current PostgreSQL migrations define; it does not approve retention periods or implement account deletion.

Schema scope reviewed: migrations `001`–`020` on the current `main` branch. Runtime cleanup behavior was checked against `src/postgres-maintenance.ts` and the maintenance runner.

## 1. Important boundaries

- The canonical account is `accounts.account_id`; the current table contains the account ID and creation timestamp, not a profile, email address or password.
- External login identifiers are stored separately in `account_platform_identities` (provider and provider subject).
- Raw PSZ session bearer tokens are not stored in PostgreSQL. The session tables store SHA-256 token digests.
- Apple/Google first-login challenges store a short-lived nonce and challenge state. Account link/unlink challenges store a token digest and a session-binding digest.
- Matchmaking/admission records contain `account_id`, `match_id` and server identifiers, but most of those tables do not have a foreign key to `accounts`.
- Audit events contain the provider subject and account ID and currently have no automatic expiry/deletion task.
- No dedicated tables for player chat, inventory, in-game purchases, player moderation sanctions or gameplay telemetry are defined in migrations `001`–`020`. This statement does not cover external processors, infrastructure logs or future services.

## 2. Table inventory

| Data category | PostgreSQL tables | Relevant stored fields | Current relationship / cleanup behavior |
|---|---|---|---|
| Canonical account | `accounts` | `account_id`, `created_at` | Parent for platform identities and sessions; no deletion/status workflow exists. |
| Platform identities | `account_platform_identities` | `account_id`, `provider`, `provider_subject`, `linked_at` | FK to `accounts` uses `ON DELETE RESTRICT`; identity rows must be handled before deleting an account. |
| Sessions | `account_sessions` | session UUID, `account_id`, token digest, created/expiry/absolute-expiry/revocation timestamps | FK to `accounts` uses `ON DELETE RESTRICT`. Maintenance deletes a session only after its latest expiry/revocation boundary is more than 30 days old. |
| Rotated session-token history | `account_session_tokens` | token digests, session UUID, issue/consume timestamps, replacement digest | FK to `account_sessions` uses `ON DELETE CASCADE`; deleting a session removes its token-digest history. |
| First-login challenges | `mobile_auth_challenges` | challenge UUID, provider, nonce, created/expiry/consumed timestamps | Not account-bound. Five-minute challenge lifetime; maintenance makes expired rows eligible for cleanup after 24 hours. |
| Link/unlink challenges | `account_identity_link_challenges`, `account_identity_unlink_challenges` | challenge UUID, account ID, provider, token digest, session-binding digest, expiry/consumption timestamps | No FK to `accounts`; cleanup after expiry plus 24 hours. Account deletion must explicitly handle outstanding rows. |
| Identity audit | `account_identity_audit_events` | account ID, provider, provider subject, action, challenge UUID, timestamp | No FK to `accounts`; no automatic cleanup task. Currently includes a direct provider subject and is therefore not anonymous. |
| Rate-limit buckets | `steam_auth_rate_limit_buckets`, `account_link_rate_limit_buckets`, `session_rate_limit_buckets` | keyed hashes, scope/action, time window, request count | Raw client network identifiers are not stored in these buckets. Maintenance removes old windows after 24 hours. Hashes remain pseudonymous/linkable data while retained. |
| Match allocations | `match_allocations` | allocation request ID, account ID, match ID, server ID, status, expiry/creation timestamps | No FK to `accounts`; expiry changes the status but current maintenance does not delete the row. |
| Admission reservations | `admission_reservations` | reservation ID, account ID, match ID, server ID, status, expiry/creation/consumption timestamps | No FK to `accounts`; expired status does not itself delete the row. |
| Consumed admission grants | `consumed_admission_grants` | grant ID, reservation ID, account ID, match ID, server ID, consumption and grant-expiry timestamps | FK to reservation uses `ON DELETE RESTRICT`; grant rows must be handled before deleting their reservation. No current cleanup task is defined here. |
| Backend service replay protection | `service_request_nonces` | service principal ID, nonce, expiry/creation timestamps | Backend-to-backend security data, not a player account record; expired rows are cleaned by maintenance. |
| Dedicated-server infrastructure | `server_instances` | provider server ID, region, build, ports, capacity, status, heartbeat sequence/time, heartbeat-token digest | Infrastructure records; no player account ID. Do not delete as part of an individual player's account deletion. |
| Provider lifecycle outbox | `provider_operations` | server ID, provider server ID, operation/status/attempts/error code and timestamps | FK to `server_instances` uses `ON DELETE RESTRICT`; infrastructure lifecycle retention, not player account deletion. |
| Provider worker liveness | `provider_worker_instances` | worker UUID, start/heartbeat/stop timestamps, health and safe error code | Process-health metadata; not a player account record. |

## 3. Current automated cleanup

The maintenance CLI currently performs bounded cleanup for:

- expired backend service-request nonces;
- expired Steam authentication, account-link and session rate-limit buckets;
- expired Apple/Google first-login challenges after the configured post-expiry grace period;
- expired account-link and account-unlink challenges after the configured post-expiry grace period;
- sessions after the latest of idle expiry, absolute expiry or revocation has been older than 30 days.

Deleting an `account_sessions` row cascades to `account_session_tokens`.

The current maintenance code does **not** delete:

- `account_identity_audit_events`;
- `match_allocations`;
- `admission_reservations`;
- `consumed_admission_grants`.

Changing a record's status to `expired` is not deletion and must not be described as data erasure.

The maintenance CLI requires an external scheduler. The cleanup code is not proof that a production scheduler is deployed or running.

## 4. Account-deletion implications

A future deletion workflow must not simply delete `accounts` and assume dependent data will cascade. The current schema contains restrictive foreign keys and account-related rows without account foreign keys.

At minimum, the implementation design must explicitly address:

1. Lock the canonical account and mark deletion pending (a pending/deletion state does not currently exist).
2. Prevent new sessions, identity links/unlinks, match allocations and admission reservations while deletion is pending.
3. Require fresh authentication and make duplicate requests idempotent.
4. Revoke all active PSZ sessions and remove their token-digest history.
5. Revoke linked provider authorization where required. Apple authorization-code exchange and secure refresh-token storage are not currently implemented; see document 043.
6. Remove platform identity links after provider-side actions are completed or safely recorded.
7. Remove or expire outstanding link/unlink challenges for the account.
8. Decide whether match allocations, reservations and consumed grants are deleted, anonymized or retained for a defined security/operational period. Respect the reservation-to-grant foreign key.
9. Decide whether identity audit events are deleted, minimized or pseudonymized. They currently contain the provider subject and have no automatic expiry.
10. Delete the canonical account only after all restrictive references are handled.
11. Send and track deletion requests for any external processor that holds account-related data.
12. Preserve only explicitly justified records for a defined retention period and disclose the exception in the Privacy Policy.

This is a design checklist, not an instruction to delete the listed tables immediately. Deletion/anonymization of match and audit records requires an approved retention policy first.

## 5. Decisions required before production

| Decision | Why it is required |
|---|---|
| Retention period for match allocations, admission reservations and consumed grants | These records contain account IDs and are not currently deleted by maintenance. |
| Retention/minimization policy for identity audit events | They retain provider subjects and account IDs indefinitely unless explicitly changed. |
| Whether retained security evidence is pseudonymized or deleted | Must balance account deletion with documented security/fraud-prevention needs. |
| Final post-expiry grace periods and production scheduler | Cleanup code alone does not establish actual deletion timing. |
| Apple authorization-code exchange, encrypted refresh-token storage and revocation | Required to revoke Sign in with Apple authorization when the account is deleted. |
| Inventory of external processors and their deletion APIs | Database deletion cannot erase data held outside this PostgreSQL database. |
| Public retention disclosures and store declarations | Privacy Policy, Apple and Google submission materials must match actual behavior. |

## 6. Verification references

- Migrations: `001`–`020`.
- Cleanup implementation: `src/postgres-maintenance.ts`.
- Maintenance entry point: `src/maintenance.ts`.
- Cross-platform deletion contract: [043 — Cross-platform account deletion release contract](043-cross-platform-account-deletion-release-contract.md).
- Release readiness: [042 — Pre-release readiness gates](042-pre-release-readiness-gates.md).

Do not mark account deletion complete until the deletion workflow, retention decisions, provider revocation and client entry points are implemented and tested.
