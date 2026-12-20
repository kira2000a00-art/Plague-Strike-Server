# 044 — PostgreSQL account-data inventory and deletion matrix

Status snapshot: 2026-12-15. This is a schema-level engineering inventory of the 20 PostgreSQL migrations currently in the server repository. It records implementation and cleanup behavior; it does not approve retention periods or implement account deletion.

## 1. Scope and limits

This inventory covers tables created or altered by migrations \`001\`–\`020\`, plus the current maintenance runner. It does not cover:

- future Unreal game-client data or Dedicated Server gameplay persistence not yet implemented;
- data held by Steam, Apple, Google, EOS, GitHub, Gmail, cloud hosting or other independent providers;
- production backups, logs or telemetry systems that have not been configured;
- local client storage on Windows, Android or iOS;
- future chat, inventory, purchases, progression, player sanctions, moderation cases, anti-cheat evidence or gameplay telemetry that are not represented by these migrations.

The final Privacy Policy and deletion process must be checked against the actual deployed configuration before production account creation is enabled.

## 2. Important boundaries

- The canonical account is \`accounts.account_id\`; the current table stores the account ID and creation timestamp, not a profile, email address or password.
- External login identifiers are stored separately in \`account_platform_identities\` as provider and provider subject.
- Raw PSZ session bearer tokens are not stored in PostgreSQL. Session tables store SHA-256 token digests.
- Apple/Google first-login challenges store a short-lived nonce and challenge state. Account link/unlink challenges store a challenge-token digest and a session-binding digest.
- Matchmaking/admission records can contain \`account_id\`, \`match_id\` and server identifiers, but most do not have a foreign key to \`accounts\`.
- Identity audit events contain the account ID and external provider subject and currently have no automatic expiry/deletion task.
- The admission proof path currently uses Steam; Apple/Google account-login tokens are not Dedicated Server admission proofs. EOS is not currently wired as an admission verifier.
- This database inventory does not cover external processors, production infrastructure logs, backups or future services.

## 3. Account and authentication tables

| Table | Stored fields relevant to an account or security | Current relationship / lifecycle |
|---|---|---|
| \`accounts\` | Canonical \`account_id\`, creation timestamp | No deletion endpoint, deletion-pending state or automatic cleanup. Parent of platform identities and sessions through \`ON DELETE RESTRICT\` foreign keys. |
| \`account_platform_identities\` | Provider (\`steam\`, \`eos\`, \`apple\`, \`google\`), provider subject, account ID, linked timestamp | No automatic expiry. Provider subject is a stable external identity identifier. Account FK uses \`ON DELETE RESTRICT\`. |
| \`account_sessions\` | Session UUID, account ID, SHA-256 token digest, creation/idle/absolute expiry and revocation timestamps | Eligible for cleanup 30 days after the latest of idle expiry, absolute expiry and revocation. Account FK uses \`ON DELETE RESTRICT\`. |
| \`account_session_tokens\` | SHA-256 token digests, session UUID, issue/consume timestamps and replacement-token digest | Cascades when its parent session is deleted. Raw bearer tokens are not stored in this table. |
| \`mobile_auth_challenges\` | Apple/Google provider, nonce, creation/expiry/consumption timestamps | Not account-bound. Five-minute challenge lifetime; eligible for cleanup 24 hours after expiry. Nonce is challenge state, not a PSZ session credential. |
| \`account_identity_link_challenges\` | Challenge UUID, challenge-token digest, account ID, session-binding hash, provider, creation/expiry/consumption timestamps | No FK to accounts. Eligible for cleanup 24 hours after expiry. |
| \`account_identity_unlink_challenges\` | Challenge UUID, challenge-token digest, account ID, session-binding hash, provider, creation/expiry/consumption timestamps | No FK to accounts. Eligible for cleanup 24 hours after expiry. |
| \`account_identity_audit_events\` | Account ID, provider, provider subject, action (\`linked\`/\`unlinked\`), challenge UUID and event timestamp | No FK to accounts. No automatic expiry/deletion task. Currently treated as append-only security audit history; retention period and lawful purpose require approval. |

## 4. Matchmaking, admission and infrastructure tables

| Table | Stored fields relevant to an account or service | Current relationship / lifecycle |
|---|---|---|
| \`match_allocations\` | Allocation request ID, account ID, match ID, server instance ID, status, expiry and creation timestamps | Contains account IDs but has no account FK. Expired allocations are transitioned by allocation logic; no automatic row-deletion policy is configured. Request IDs support idempotency. |
| \`admission_reservations\` | Reservation ID, account ID, match ID, server instance ID, status, expiry/creation/consumption timestamps, allocation request ID, issuance fingerprint and protected grant envelope | Contains account IDs but has no account FK. No general cleanup task is configured. Reservation history and idempotency lifecycle need a separate policy. |
| \`consumed_admission_grants\` | Grant JTI, reservation ID, account ID, match ID, server instance ID, consumption timestamp and grant expiry | Contains account IDs but has no account FK. Has an \`ON DELETE RESTRICT\` FK to its reservation and is part of replay protection. No cleanup task is configured. |
| \`server_instances\` | Provider server ID, region, build, port/capacity, player count, status, heartbeat sequence/time, heartbeat-token digest and timestamps | Infrastructure record; no player account ID. Stale instances are marked offline, but registry rows are not deleted by maintenance. |
| \`provider_operations\` | Server/provider IDs, operation type/status, attempt count, worker/lease IDs, safe error code and timestamps | Durable infrastructure outbox/reconciliation history. No cleanup task is configured; FK restricts deletion of the related server instance. |
| \`provider_worker_instances\` | Worker UUID, start/heartbeat/stop timestamps, health status and safe error code | Worker liveness history; no cleanup task is configured. Not a player account record. |

## 5. Operational and anti-abuse records

| Table | Stored fields | Current repository lifecycle |
|---|---|---|
| \`service_request_nonces\` | Service principal ID, request nonce, expiry and creation timestamps | Eligible for cleanup 10 minutes after expiry. Backend-to-backend replay protection, not a player account record. |
| \`steam_auth_rate_limit_buckets\` | Hashed client key, rate-limit window and request count | Eligible for cleanup when the window start is older than 24 hours. |
| \`session_rate_limit_buckets\` | Hashed account/client scope, action, window and request count | Eligible for cleanup when the window start is older than 24 hours. |
| \`account_link_rate_limit_buckets\` | Hashed account/client scope, action, window and request count | Eligible for cleanup when the window start is older than 24 hours. |

Raw client network identifiers are not stored in these rate-limit buckets. The stored hashes remain pseudonymous/linkable data while retained.

## 6. Current automated cleanup

The bounded PostgreSQL maintenance CLI currently performs cleanup for:

- expired backend service-request nonces;
- expired Steam-authentication, account-link and session rate-limit buckets;
- expired Apple/Google first-login challenges after the configured post-expiry grace period;
- expired account-link and account-unlink challenges after the configured post-expiry grace period;
- sessions after the latest of idle expiry, absolute expiry or revocation has been older than 30 days.

Deleting an \`account_sessions\` row cascades to \`account_session_tokens\`.

The current maintenance code does **not** delete:

- \`account_identity_audit_events\`;
- \`match_allocations\`;
- \`admission_reservations\`;
- \`consumed_admission_grants\`;
- \`server_instances\`, \`provider_operations\` or \`provider_worker_instances\`.

Changing a record's status to \`expired\` or \`offline\` is not deletion and must not be described as data erasure.

The maintenance CLI does not schedule itself. A trusted external scheduler must be deployed and monitored. The configured cleanup windows are operational defaults, not approved legal retention periods.

## 7. Account-deletion implications

A future deletion workflow must not simply delete \`accounts\` and assume dependent data will cascade. The current schema contains restrictive foreign keys and account-related rows without account foreign keys.

At minimum, the implementation design must explicitly address:

1. Lock the canonical account and mark deletion pending; a pending/deletion state does not currently exist.
2. Prevent new sessions, identity links/unlinks, match allocations and admission reservations while deletion is pending.
3. Require fresh account-holder authorization, make duplicate requests idempotent and provide a recovery path for users who have lost access to all linked providers.
4. Revoke all active PSZ sessions and remove their token-digest history.
5. Revoke linked provider authorization where required. Apple authorization-code exchange, encrypted refresh-token storage and server-to-server account-change notifications are not currently implemented; see document 043.
6. Remove provider identity links only after provider-side actions are completed or safely recorded.
7. Remove or expire outstanding first-login, link and unlink challenges for the account/provider.
8. Resolve active matches, reservations and admission grants before deleting or pseudonymizing their account references; preserve replay protection and idempotency for an approved period.
9. Decide whether identity audit events are retained, minimized, pseudonymized or deleted. They currently contain provider subjects and have no automatic expiry.
10. Delete the canonical account only after all restrictive references and external dependencies are handled.
11. Send and track deletion requests for external processors that hold account-related data.
12. Preserve only explicitly justified records for a defined retention period and disclose the exception in the Privacy Policy.
13. Include backup retention and deletion propagation. Production backup systems are not configured by this repository.

This is a design checklist, not an instruction to delete the listed tables immediately. Retention, pseudonymization or deletion of match, admission, audit and infrastructure records requires an approved policy first.

## 8. Decisions required before production

| Decision | Why it is required |
|---|---|
| Retention period for match allocations, admission reservations and consumed grants | These records contain account IDs and are not currently deleted by maintenance. |
| Retention/minimization policy for identity audit events | They retain provider subjects and account IDs without an automatic expiry. |
| Retention for community-server moderation records | Community-server owners administer local bans; any records the game service itself stores must be inventoried separately from records held only by independent server operators. |
| Whether retained security evidence is pseudonymized or deleted | Balance account deletion with documented security/fraud-prevention needs and a defined time limit. |
| Final post-expiry grace periods and production scheduler | Cleanup code alone does not establish actual deletion timing. |
| Apple authorization-code exchange, encrypted refresh-token storage and server-to-server notifications | Required to revoke Sign in with Apple authorization and reconcile provider-side account changes. |
| Inventory of external processors and their deletion APIs | Deleting this PostgreSQL database cannot erase data held outside it. |
| Public retention disclosures and store declarations | Privacy Policy, Apple and Google submission materials must match actual behavior. |

## 9. Verification references

- PostgreSQL migrations: \`001\`–\`020\`.
- Cleanup implementation: \`src/postgres-maintenance.ts\`.
- Maintenance entry point: \`src/maintenance.ts\`.
- Cross-platform deletion contract: [043 — Cross-platform account deletion release contract](043-cross-platform-account-deletion-release-contract.md).
- Pre-release gates: [042 — Pre-release readiness gates](042-pre-release-readiness-gates.md).

Do not mark account deletion complete until the deletion workflow, retention decisions, provider revocation, external processor handling and client entry points are implemented and tested.
