# 024 — Bounded PostgreSQL maintenance and retention policy

## Execution model

Maintenance is an explicit, separate CLI operation. It is not started by the API process and does not run automatically. This prevents a web process restart or horizontal scale-out from unexpectedly initiating database deletion.

Commands:

- `npm run maintenance -- --dry-run`: report eligible row counts; performs no writes.
- `npm run maintenance -- --apply`: delete eligible rows in bounded batches and mark stale Dedicated Server registry rows offline.

The command requires the same explicit `DATABASE_URL` and `DATABASE_SSL=true|false` configuration as migrations. Production must use database TLS with certificate verification. Use a dedicated maintenance credential with only the privileges needed for the listed tables when operational roles are introduced.

Each cleanup table is processed in batches of at most 1,000 rows, up to 100 batches per table per invocation. The server sweep marks at most 1,000 stale instances per invocation and never deletes server registry rows. Live-server heartbeat threshold is SERVER_HEARTBEAT_MAX_AGE_SECONDS (default 30; valid range 5–3600 seconds). Provisioning instances without a heartbeat use the separate SERVER_PROVISIONING_TIMEOUT_SECONDS startup threshold (default 300; valid range 30–3600 seconds), so slow provider startup is not incorrectly treated as a missed heartbeat. PostgreSQL `FOR UPDATE SKIP LOCKED` permits concurrent maintenance workers without blocking each other on the same rows. A later invocation can continue if the batch ceiling is reached.

## Configured cleanup windows (proposed operational defaults)

| Data | Retention condition | Reason |
|---|---|---|
| Service request nonces | Expiry timestamp plus 10-minute grace | Authentication rejects requests outside the configured clock-skew window; grace allows operational inspection. |
| Steam/session/account-link rate-limit buckets | Window start older than 24 hours | Long after the largest configured one-hour rate-limit window. |
| Account-link, account-unlink and Apple/Google login challenges | Expiry plus 24 hours | Challenges are single-use and already invalid after expiry; grace preserves recent troubleshooting context. |
| Account sessions and token history | Latest idle expiry, absolute expiry, or revocation older than 30 days | Session is unusable before deletion; token rows cascade with the session. |

The 24-hour and 30-day windows are conservative operational defaults, not statutory retention advice. Revisit them before launch against the final privacy policy, legal requirements, support needs and incident-response policy.

## Deliberately retained records

This job does not delete:

- admission reservations or consumed admission grants: their idempotency/replay and foreign-key relationships need a separately approved lifecycle;
- match allocations: allocation request identifiers currently serve as idempotency records;
- account identity audit events: append-only security history;
- canonical accounts and linked platform identities.

No retention policy has been inferred for those records. They remain until an explicit lifecycle and recovery policy is approved.


## Community Agent command and audit retention

Community Agent command history and `community_server_audit_events` are intentionally outside the cleanup allowlist.

- `community_server_commands` has a permanent unique constraint on `(community_server_id, idempotency_key)`. Deleting an old command would allow a delayed client retry to reuse that key and create a second operation unless a separate idempotency tombstone is retained.
- `community_server_audit_events.command_id` references commands with `ON DELETE RESTRICT`. Audit rows therefore prevent command deletion while linked events remain.
- Command expiry is an execution deadline, not a data-retention deadline. Expired queued commands become `expired`; commands that may already have been delivered or started are recorded as `execution_indeterminate`. Those records remain available for investigation.
- The existing indexes support queued-command polling, the single active lifecycle-command constraint, idempotency lookup, and per-server audit chronology. They do not define a retention policy.

No age-based deletion or archival is currently implemented for these two tables. Before introducing one, define an explicit maximum client retry/idempotency horizon, retain a durable idempotency tombstone beyond that horizon, define audit retention and export integrity, and test foreign-key-safe archival/restore. Do not partition or detach audit data until those requirements are designed and validated against PostgreSQL 19.

## Safety

- Dry-run is separate from apply; apply must be explicitly selected.
- Table names and predicates are a fixed source-code allowlist; no SQL identifiers come from environment or command-line input.
- Deletions use database time and small batches.
- The API process never invokes this command. Schedule the CLI externally if automatic stale-server detection is required; no scheduler is installed or configured by this repository.
- Run `--dry-run` first and retain a verified database backup before the first production `--apply`.
- This tool is not a backup system and does not replace point-in-time recovery, backup encryption, off-site storage or restore drills.

## Validation

CI uses an isolated PostgreSQL 19 service. The integration test seeds expired and unexpired rows, previews the plan, applies cleanup and verifies that only rows beyond the documented retention windows are removed, including the session-token cascade. Dedicated Server maintenance tests verify that stale provisioning and draining instances become offline while a recently created provisioning instance and a fresh ready instance remain unchanged.
