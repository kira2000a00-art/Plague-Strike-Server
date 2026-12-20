# Community VPS Agent Control Plane — Implementation Status

Status: partial implementation with an initial Linux Community Agent and PostgreSQL-backed command lifecycle. This is not production-certified. The document distinguishes implemented behavior from remaining release blockers.

## Implemented Backend files

- `migrations/055_community_agent_control_plane.sql`: pairing challenges, community server records, Agent credential digests, durable commands and audit events. The file was moved from conflicting version 018 to 055 because `018_mobile_identity_providers.sql` already owns version 018.
- `migrations/056_community_agent_fencing_and_rate_limits.sql`: process-generation history, command delivery-generation binding, and PostgreSQL rate-limit buckets.
- `migrations/057_community_agent_pairing_retention.sql`: expiry index for pairing-challenge cleanup.
- `migrations/058_account_identity_link_challenge_retention.sql`: unfiltered expiry index for account-link challenge retention, including consumed challenges.
- `migrations/059_mobile_and_unlink_challenge_retention.sql`: unfiltered expiry indexes for mobile-auth and account-unlink challenge retention.
- `src/postgres-community-agent-store.ts`: PostgreSQL operations for pairing, one-time enrollment, token authentication, heartbeat updates, command polling, acknowledgements, results, rate limiting and owner command insertion.
- `src/community-agent-http-handler.ts`: HTTPS-only HTTP routes for owner pairing challenge creation and Agent enrollment, heartbeat, command polling, acknowledgement and result reporting.
- `src/postgres-api-runtime.ts` and `src/api-http-application.ts`: runtime composition and route registration.
- `src/server-config.ts`, `src/server.ts`, `ops/systemd/psz-api.service`: dedicated `COMMUNITY_AGENT_RATE_LIMIT_PEPPER` secret wiring.
- `src/postgres-community-agent-concurrency.test.ts`: PostgreSQL 19 integration tests for concurrent polling, ACK/result serialization, generation fencing, delivery lease recovery, expiry, credential-revocation serialization and idempotency.
- `src/postgres-maintenance-indexes.test.ts`: PostgreSQL 19 regression test that verifies full retention indexes cover consumed and unconsumed rows for account-link, mobile-auth and account-unlink challenges while preserving the existing partial indexes for active-challenge queries.
- `src/community-agent-http-handler.test.ts`: HTTP request validation tests, including rejection of unsupported Agent-supplied transition timestamps.

## Implemented Linux Agent files

- `agent/linux/cmd/psz-agent/main.go`: Agent executable entry point.
- `agent/linux/internal/agent/agent.go`: HTTPS client, heartbeat/poll loop, fixed systemd operation controller, durable pending-command journal and process-generation handling.
- `agent/linux/internal/agent/agent_protocol_test.go` and `agent_test.go`: protocol, execution, duplicate-command and restart-recovery tests.
- `agent/linux/scripts/install.sh` and related guard/rollback scripts: guarded installation and rollback paths.
- `agent/linux/systemd/psz-community-agent.service` and `agent/linux/sudoers/psz-community-agent`: unprivileged service configuration and narrow systemd command allowlist.
- `agent/linux/README.md` and `agent/linux/config.example.json`: installation and configuration guidance.

## HTTP routes currently registered

All routes require HTTPS and JSON POST bodies.

- `POST /v1/community-agent/pairing-challenges`: authenticated owner session; cookie sessions also require Origin and CSRF validation. Body: `serverLabel`. Returns a one-time `pszp_` pairing code.
- `POST /v1/community-agent/enroll`: one-time pairing code redemption. Body: `protocolVersion: "1"`, `pairingCode`. Returns the Agent bearer credential once.
- `POST /v1/community-agent/heartbeat`: Agent bearer credential; validates protocol version, process generation, sequence, process state and bounded optional telemetry.
- `POST /v1/community-agent/commands/poll`: Agent bearer credential; returns zero or one queued command.
- `POST /v1/community-agent/commands/{commandId}/ack`: accepts or rejects a delivered command for the current process generation.
- `POST /v1/community-agent/commands/{commandId}/result`: records running/succeeded/failed state and bounded diagnostic fields.

## Current security and lifecycle properties

- Pairing codes and Agent credentials are generated with Node cryptographic randomness; PostgreSQL stores SHA-256 digests, not raw secrets.
- Pairing redemption locks and consumes the challenge in one PostgreSQL transaction.
- Agent credentials are scoped to one community server and checked against active credential/server rows.
- Heartbeats are serialized per server; sequence numbers must increase within a generation. A previously retired generation cannot become current again.
- Command polling uses a transaction and `FOR UPDATE SKIP LOCKED`; delivery records the process generation.
- Only unacknowledged deliveries can be reclaimed after the delivery lease; accepted/running commands are not redelivered by lease expiry.
- Acknowledgement and result transitions are checked against the active credential, current process generation, command state and expiry.
- Owner command insertion checks account ownership and idempotency. `server.update` is rejected until signed-artifact verification and rollback exist.
- The Linux Agent accepts only `server.start`, `server.stop`, `server.restart` and `server.status.refresh`, with empty parameters. It does not execute arbitrary shell commands or Backend-provided executable paths.
- Agent config and state files are checked for regular-file ownership and mode `0600`; state updates use atomic replacement and directory synchronization.
- The Agent persists command phases before acknowledgement/execution. If it restarts while execution may have occurred, it reports `execution_indeterminate` and does not replay the operation.
- Rate-limit buckets are PostgreSQL-backed and keyed with a dedicated pepper; deployment must install the new systemd credential.

## Retention and maintenance

- Community Agent rate-limit buckets are removed when their window start is older than 24 hours.
- Pairing challenges are removed only when their expiry is older than 24 hours, preserving a 24-hour post-expiry investigation/retry grace period. The cleanup uses the indexed `expires_at` column and the maintenance runner's bounded batches.
- Account-link, mobile-auth and account-unlink challenges are removed only when their expiry is older than 24 hours. Their unfiltered `expires_at` indexes cover consumed and unconsumed challenges; the older partial indexes remain for active-challenge lookup paths.
- Process-generation history, command rows and audit events are deliberately not deleted: there is no approved retention contract yet, and generation history participates in fencing against retired Agent processes while command rows preserve idempotency history and audit evidence.
- A future retention policy for command and audit history must define the effect on idempotency retries, support investigations and compliance before cleanup is implemented.

## Configuration

Add a high-entropy secret of at least 32 UTF-8 bytes as the systemd credential:

`/etc/plague-strike/credentials/COMMUNITY_AGENT_RATE_LIMIT_PEPPER`

The API unit loads it through `LoadCredential=`. Do not put it in `api.env`, source control or logs.

Current defaults in code: pairing lifetime 600 seconds, command lifetime 120 seconds, rate-limit window 60 seconds, heartbeat interval 15 seconds, Agent polling interval 3 seconds and delivery lease 30 seconds. These are initial implementation defaults, not load-tested capacity guarantees.

## Remaining release blockers

1. Command polling responds immediately; the RFC's 25-second long-poll behavior is not implemented.
2. Owner command insertion exists in the store, but a user-facing authenticated HTTP route for queueing Start/Stop/Restart/Status commands is not yet wired.
3. Agent credential revocation and rotation routes are not implemented. There is no application-level revoke handler covered by the integration tests; the credential-revocation concurrency test models the database lock/update transaction directly.
4. Signed server updates, configuration editing, public listing metadata, Valve query provider and firewall management are not implemented. `server.update` remains disabled.
5. The exact API contract still needs end-to-end testing against a deployed Backend and a real Linux VPS. No production deployment is certified.
6. The heartbeat interval is fixed by the Backend handler rather than centrally configurable.
7. Load testing, operational monitoring and production recovery exercises remain outstanding. Passing CI is not a capacity or availability guarantee.

## Validation

- Latest PR CI for the account-link challenge retention index: [run 50679523480](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/50679523480) — **SUCCESS**. Backend verification reported 374 tests passed, 0 failed and 0 skipped; PostgreSQL 19 integration tests ran. Linux Agent Go tests, installer rollback checks, systemd and sudoers validation also passed.
- Earlier CI for the concurrent duplicate ACK/result tests: [run 50674939055](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/50674939055) — **SUCCESS**.
- No real VPS end-to-end test or load test has been performed. This implementation remains a Draft and is not production-certified.
