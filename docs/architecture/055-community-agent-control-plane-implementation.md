# Community VPS Agent Control Plane — Implementation Status

Status: partial Backend implementation committed; not release-ready. This document describes code present in the repository and explicitly separates remaining protocol work.

## Implemented files

- `migrations/055_community_agent_control_plane.sql`: pairing challenges, community server records, Agent credential digests, durable commands and audit events. The file was moved from the conflicting version 018 to 055 because `018_mobile_identity_providers.sql` already owns version 018.
- `migrations/056_community_agent_fencing_and_rate_limits.sql`: process-generation history, command delivery-generation binding, and PostgreSQL rate-limit buckets.
- `migrations/063_community_agent_execution_boundary.sql`: explicit `executing` and retained `execution_indeterminate` states; extends the active lifecycle-command index to keep ambiguous operations locked.
- `src/postgres-community-agent-store.ts`: PostgreSQL operations for pairing, one-time enrollment, token authentication, heartbeat updates, command polling, acknowledgements, results, rate limiting and owner command insertion.
- `src/community-agent-http-handler.ts`: HTTPS-only HTTP routes for owner pairing challenge creation and Agent enrollment, heartbeat, command polling, acknowledgement and result reporting.
- `src/postgres-api-runtime.ts` and `src/api-http-application.ts`: runtime composition and route registration.
- `src/server-config.ts`, `src/server.ts`, `ops/systemd/psz-api.service`: dedicated `COMMUNITY_AGENT_RATE_LIMIT_PEPPER` secret wiring.
- `src/postgres-api-runtime.test.ts` and `src/server-config.test.ts`: route-mount/authentication and configuration coverage added. These tests have not been executed in this change.

## HTTP routes currently registered

All routes require HTTPS and JSON POST bodies.

- `POST /v1/community-agent/pairing-challenges`: authenticated owner session; cookie sessions also require Origin and CSRF validation. Body: `serverLabel`. Returns a one-time `pszp_` pairing code.
- `POST /v1/community-agent/enroll`: one-time pairing code redemption. Body: `protocolVersion: "1"`, `pairingCode`. Returns the Agent bearer credential once.
- `POST /v1/community-agent/heartbeat`: Agent bearer credential; validates protocol version, process generation, sequence, process state and bounded optional telemetry.
- `POST /v1/community-agent/commands/poll`: Agent bearer credential; returns zero or one queued command.
- `POST /v1/community-agent/commands/{commandId}/ack`: accepts or rejects a delivered command for the current process generation.
- `POST /v1/community-agent/commands/{commandId}/result`: records running/executing/execution_indeterminate/succeeded/failed/expired state and bounded diagnostic fields.
- Result timestamps (`started_at`, `completed_at`, and transition timestamps) are assigned by PostgreSQL; the HTTP protocol does not accept Agent-supplied `startedAt` or `completedAt` fields. This avoids silently accepting client timestamps that are not persisted.

## Security properties in the current code

- Pairing codes and Agent credentials are generated with Node cryptographic randomness; PostgreSQL stores SHA-256 digests, not raw secrets.
- Pairing redemption locks and consumes the challenge in one PostgreSQL transaction.
- Agent credentials are scoped to one community server and checked against active credential/server rows.
- Heartbeats are serialized per server; sequence numbers must increase within a generation. A previously retired generation cannot become current again.
- If a restored local `state.json` contains a heartbeat sequence older than the Backend row, the authenticated Agent receives `409 STALE_HEARTBEAT_SEQUENCE` with the server's last accepted sequence as a decimal string. The Windows Agent persists that value and retries once with the next sequence; it does not rotate process generation or clear command/deduplication state. The Backend still locks the server row and enforces strict monotonic increase. Repeated conflicts (for example, concurrent Agents) are retried on a later heartbeat rather than bypassing fencing.
- Command polling uses a transaction and `FOR UPDATE SKIP LOCKED`; delivery records the process generation. Unacknowledged deliveries are reclaimed after a lease or generation change; `accepted` commands are reclaimed only after a generation change; `running` commands are never replayed.
- Acknowledgement and result transitions are checked against the active credential, command delivery generation, command state and expiry. Polling expires queued/delivered/accepted commands, but moves expired `running` and `executing` commands to retained `execution_indeterminate`; it never requeues `running`, `executing` or `execution_indeterminate`. Same-delivery-generation late terminal results remain admissible.
- Windows Agent clears only pre-execution local phases (`received`, `accepted`, `running`) when the Dedicated Server generation changes, without adding the command to its completed journal. It durably writes local `executing`, reports `executing` to Backend, and invokes SCM only after receiving a successful Backend acknowledgement. If that acknowledgement is lost, SCM is not invoked; recovery from local `executing` reports `execution_indeterminate` and never replays. An `accepted`/`running` command that expires before the local execution boundary reports `expired`, allowing Backend to release the lifecycle lock without a service mutation. A `received` command is finalized locally before acknowledgement and its undelivered Backend row expires normally.
- Owner command insertion checks account ownership and idempotency. `server.update` is rejected until signed-artifact verification and rollback exist.
- Rate-limit buckets are PostgreSQL-backed and keyed with a dedicated pepper; deployment must install the new systemd credential.

## Configuration

Add a high-entropy secret of at least 32 UTF-8 bytes as the systemd credential:

`/etc/plague-strike/credentials/COMMUNITY_AGENT_RATE_LIMIT_PEPPER`

The API unit loads it through `LoadCredential=`. Do not put it in `api.env`, source control or logs.

Current defaults in code: pairing lifetime 600 seconds, command lifetime 120 seconds, rate-limit window 60 seconds, heartbeat interval advertised as 15 seconds. These values are initial implementation defaults, not load-tested capacity guarantees.

## Remaining release blockers

1. Command polling currently responds immediately; the RFC's 25-second long-poll behavior is not implemented.
2. Owner command insertion exists in the store, but a user-facing authenticated HTTP route for queueing Start/Stop/Restart/Status commands is not yet wired.
3. Agent credential revocation and rotation routes are not implemented.
4. Agent binary, secure local credential storage, durable command deduplication and process supervision are not implemented.
5. The current Agent protocol accepts only empty parameter objects for `server.start`, `server.stop`, `server.restart` and `server.status.refresh`; the store rejects non-empty or non-plain parameter objects before database insertion. Signed server update artifact verification and rollback are not implemented, so `server.update` remains disabled.
6. The current heartbeat interval is fixed in the handler rather than centrally configurable.
7. Concurrency, replay, migration, PostgreSQL 19 integration and load tests must pass in a real Node/PostgreSQL environment before release.
8. Native Windows SCM behavior, service ACLs and actual Dedicated Server process identity still require validation on a Windows host; CI does not replace that environment test.
9. A supported operator reconciliation procedure for retained `execution_indeterminate` commands or Backend state conflicts is not implemented. These rows deliberately retain the per-server lifecycle lock; no operator API may be used until its authorization, evidence and audit model are implemented. Manual deletion of the Agent state file is unsafe because it removes the deduplication journal.

The initial control-plane implementation was documented before its CI baseline was available. Current CI results are tracked on the active pull request; they do not establish production readiness or replace PostgreSQL 19 integration, load or real-host validation.
