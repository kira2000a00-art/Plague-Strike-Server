# 044 — Current account-data inventory and deletion impact

Status snapshot: 2026-12-15. This is a schema-level engineering inventory of the current server repository migrations 001–020. It is not a legal retention decision, a complete inventory of future game data, or an implemented account-deletion workflow.

## Scope and limits

This inventory covers tables created or altered by the 20 PostgreSQL migrations currently in the repository. It does not cover:
- future Unreal game-client data or Dedicated Server gameplay persistence that has not been implemented;
- data held by Steam, Apple, Google, EOS, GitHub, Gmail, cloud hosting or other independent providers;
- production backups, logs or telemetry systems that have not been configured;
- local client storage on Windows, Android or iOS.

The final Privacy Policy and deletion process must be checked against the actual deployed configuration before account creation is enabled.

## Tables containing account identifiers or authentication material

| Table | Stored fields relevant to an account or security | Current repository lifecycle |
|---|---|---|
| `accounts` | Canonical `account_id`, creation timestamp | No deletion endpoint or automatic cleanup. It is the parent of platform identities and sessions through `ON DELETE RESTRICT` foreign keys. |
| `account_platform_identities` | Provider (`steam`, `eos`, `apple`, `google`), provider subject, canonical account ID, linked timestamp | No automatic expiry. Provider subject is a stable external identity identifier. Account FK uses `ON DELETE RESTRICT`. |
| `account_sessions` | Session UUID, account ID, SHA-256 token digest, creation/idle/absolute expiry, revocation timestamp | Eligible for cleanup 30 days after the latest of idle expiry, absolute expiry and revocation. Account FK uses `ON DELETE RESTRICT`. |
| `account_session_tokens` | SHA-256 token digests, session UUID, issue/consume timestamps, replacement-token digest | Cascades when its parent session is deleted. Raw bearer tokens are not stored in this table. |
| `account_identity_link_challenges` | Challenge UUID, challenge-token digest, account ID, session-binding hash, provider, creation/expiry/consumption timestamps | Eligible for cleanup 24 hours after expiry. |
| `account_identity_unlink_challenges` | Challenge UUID, challenge-token digest, account ID, session-binding hash, provider, creation/expiry/consumption timestamps | Eligible for cleanup 24 hours after expiry. |
| `mobile_auth_challenges` | Apple/Google provider, nonce value, creation/expiry/consumption timestamps | Five-minute challenge lifetime; eligible for cleanup 24 hours after expiry. The nonce is stored as challenge state, not as a PSZ session credential. |
| `account_identity_audit_events` | Account ID, provider, provider subject, action (`linked`/`unlinked`), challenge UUID, event timestamp | No automatic expiry or deletion task. The records are currently treated as append-only security audit history; a retention period and lawful purpose still require approval. |
| `match_allocations` | Allocation request ID, account ID, match ID, server instance ID, status, expiry and creation timestamps | Expired allocations are transitioned by allocation logic, but no automatic row-deletion policy is configured. Allocation request IDs support idempotency. There is no account FK. |
| `admission_reservations` | Reservation ID, account ID, match ID, server instance ID, status, expiry/creation/consumption timestamps, allocation request ID, issuance fingerprint and protected grant envelope | No general cleanup task is configured. The protected grant envelope is consumed through the admission flow; reservation history and idempotency lifecycle need a separate policy. There is no account FK. |
| `consumed_admission_grants` | Grant JTI, reservation ID, account ID, match ID, server instance ID, consumption timestamp and grant expiry | No cleanup task is configured. It has an `ON DELETE RESTRICT` FK to its reservation and is part of replay protection. There is no account FK. |

## Operational and anti-abuse records

| Table | Stored fields | Current repository lifecycle |
|---|---|---|
| `service_request_nonces` | Service principal ID, request nonce, expiry and creation timestamps | Eligible for cleanup 10 minutes after expiry. |
| `steam_auth_rate_limit_buckets` | Hashed client key, rate-limit window and request count | Eligible for cleanup when the window start is older than 24 hours. |
| `session_rate_limit_buckets` | Hashed account/client scope, action, window and request count | Eligible for cleanup when the window start is older than 24 hours. |
| `account_link_rate_limit_buckets` | Hashed account/client scope, action, window and request count | Eligible for cleanup when the window start is older than 24 hours. |
| `server_instances` | Provider server ID, region, build, port/capacity, player count, status, heartbeat sequence/time, heartbeat-token digest and timestamps | Stale instances are marked offline; registry rows are not deleted by maintenance. No direct player account ID is stored here. |
| `provider_operations` | Server instance/provider IDs, operation type/status, attempt count, worker/lease IDs, safe error code and timestamps | Durable outbox/reconciliation history; no cleanup task is configured. FK restricts deletion of the related server instance. |
| `provider_worker_instances` | Worker UUID, start/heartbeat/stop timestamps, health status and safe error code | Liveness history is retained; no cleanup task is configured. |

## Important schema relationships for account deletion

1. Deleting an `accounts` row directly will fail while `account_platform_identities` or `account_sessions` rows still reference it. Their foreign keys explicitly use `ON DELETE RESTRICT`.
2. `account_session_tokens` are deleted through the session's `ON DELETE CASCADE` relationship, but only after the parent session is removed.
3. `match_allocations`, `admission_reservations`, `consumed_admission_grants`, `account_identity_link_challenges`, `account_identity_unlink_challenges` and `account_identity_audit_events` contain account identifiers but do not all have an account foreign key. Deleting the canonical account row would not automatically remove or anonymize those records.
4. `consumed_admission_grants` references reservations with `ON DELETE RESTRICT`; any approved cleanup order must account for this dependency and preserve replay/idempotency guarantees.
5. Identity audit events retain the external provider subject. Keeping them indefinitely is not a final privacy decision; retention, pseudonymization or deletion must be explicitly approved.
6. The current Apple login route accepts an ID token only. The repository does not yet exchange Apple's authorization code or persist an Apple refresh token for deletion-time token revocation. If implemented, that credential custody must be included in the data inventory, privacy disclosure, encryption/key-rotation plan and deletion workflow.
7. No complete gameplay, inventory, progression, chat, purchase, moderation-case or anti-cheat evidence schema exists in these migrations. Do not claim those future data categories are already represented by this database inventory.

## Deletion workflow prerequisites

Before implementing an irreversible deletion endpoint:

- Approve a per-table deletion, anonymization or retention decision, including the purpose and time limit for every retained identifier.
- Decide how an account enters a deletion-pending state and how sign-in, session issuance, identity linking, matchmaking, allocation and reservation issuance are blocked during processing.
- Revoke all PSZ sessions and remove session-token digests in a transactionally safe order.
- Remove or unlink provider identities only after fresh account-holder authorization; handle Apple token revocation through a durable, retryable provider-operation workflow when credentials are available.
- Resolve active matches, reservations and admission grants before deleting or pseudonymizing their account references; preserve replay protection and idempotency for the required period.
- Decide whether audit events are retained, pseudonymized or deleted, and document the decision in the Privacy Policy.
- Include external processors and backup retention/deletion propagation. Neither is configured by the current repository.
- Add integration tests for duplicate requests, concurrent linking/unlinking, match allocation races, reservation consumption, provider outages, retries, retained records and full post-deletion sign-in rejection.

This inventory is the prerequisite for a deletion design. It deliberately does not choose a retention period or execute deletion for records whose security, idempotency or legal purpose has not been approved.
