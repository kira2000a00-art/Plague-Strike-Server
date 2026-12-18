# Community VPS Agent Control Plane — Implementation Status

Status: partial Backend implementation committed; not release-ready. This document describes code present in the repository and explicitly separates remaining protocol work.

## Implemented files

- `migrations/055_community_agent_control_plane.sql`: pairing challenges, community server records, Agent credential digests, durable commands and audit events. The file was moved from the conflicting version 018 to 055 because `018_mobile_identity_providers.sql` already owns version 018.
- `migrations/056_community_agent_fencing_and_rate_limits.sql`: process-generation history, command delivery-generation binding, and PostgreSQL rate-limit buckets.
- `migrations/057_community_agent_owner_command_rate_limit.sql`: adds the authenticated owner-command rate-limit action.
- `migrations/058_community_agent_command_delivery_leases.sql`: adds a 30-second delivery lease and attempt counter so a command whose poll response was lost can be redelivered with the same command ID.
- `src/postgres-community-agent-store.ts`: PostgreSQL operations for pairing, one-time enrollment, token authentication, owner-authorized credential revocation/rotation, heartbeat updates, lease-based command polling/redelivery, acknowledgements, results, rate limiting and idempotent owner command insertion.
- `src/community-agent-http-handler.ts`: HTTPS-only HTTP routes for pairing, enrollment, owner command insertion, credential revocation/rotation, heartbeat, 25-second command long polling, acknowledgement and result reporting. Error responses use the RFC envelope (`errorCode`, safe `message`, generated `requestId`); 429 responses include `Retry-After: 60`.
- `community-agent/`: initial standalone Go module containing the v1 HTTPS protocol client, bounded response handling, strict command-operation/parameter validation and client tests. It is transport-only; enrollment persistence, durable command deduplication and OS process supervision are not implemented.
- `src/postgres-api-runtime.ts` and `src/api-http-application.ts`: runtime composition and route registration.
- `src/server-config.ts`, `src/server.ts`, `ops/systemd/psz-api.service`: dedicated `COMMUNITY_AGENT_RATE_LIMIT_PEPPER` secret wiring.
- `src/node-api-server.ts`: propagates client disconnects into the Fetch `Request.signal`, allowing a long poll to stop when its HTTP client goes away.
- `src/postgres-api-runtime.test.ts`, `src/community-agent-http-handler.test.ts`, `src/node-api-server.test.ts`, `src/server-config.test.ts` and `src/postgres-community-agent-store.test.ts`: route-mount/authentication, immediate command delivery, revoked-credential handling, credential rotation, command-parameter validation, error-envelope/Retry-After behavior, enrollment heartbeat interval, disconnect-abort handling and lease-expiry redelivery coverage added. These tests have not been executed in this change.

## HTTP routes currently registered

All routes require HTTPS and JSON POST bodies.

- `POST /v1/community-agent/pairing-challenges`: authenticated owner session; cookie sessions also require Origin and CSRF validation. Body: `serverLabel`. Returns a one-time `pszp_` pairing code.
- `POST /v1/community-agent/enroll`: one-time pairing code redemption. Body: `protocolVersion: "1"`, `pairingCode`. Returns the Agent bearer credential once, `protocolVersion: 1`, and the current `heartbeatIntervalSeconds: 15`.
- `POST /v1/community-agent/heartbeat`: Agent bearer credential; validates protocol version, process generation, sequence, process state and bounded optional telemetry.
- `POST /v1/community-agent/commands/poll`: Agent bearer credential; holds the request for up to 25 seconds, checking PostgreSQL for work every 500 ms; returns zero or one command. An unacknowledged `delivered` command becomes eligible for redelivery after its 30-second lease expires, retaining the same `commandId`.
- `POST /v1/community-agent/commands/{commandId}/ack`: accepts or rejects a delivered command for the current process generation.
- `POST /v1/community-agent/commands/{commandId}/result`: records running/succeeded/failed state and bounded diagnostic fields.
- `POST /v1/community-servers/{serverId}/commands`: authenticated owner command insertion with `Idempotency-Key`; Stop/Restart require `gracefulTimeoutSeconds` from 1 to 120. `server.update` remains unavailable.
- `POST /v1/community-servers/{serverId}/agent-credential/revoke`: revokes the active Agent credential; repeated revocation is idempotent.
- `POST /v1/community-servers/{serverId}/agent-credential/rotate`: atomically revokes the previous credential and returns a replacement secret once. Existing long polls detect revocation on their next database check.

## Security properties in the current code

- Pairing codes and Agent credentials are generated with Node cryptographic randomness; PostgreSQL stores SHA-256 digests, not raw secrets.
- Pairing redemption locks and consumes the challenge in one PostgreSQL transaction.
- Agent credentials are scoped to one community server and checked against active credential/server rows.
- Heartbeats are serialized per server; sequence numbers must increase within a generation. A previously retired generation cannot become current again.
- Command polling uses a transaction and `FOR UPDATE SKIP LOCKED`; delivery records the process generation, starts a 30-second lease and increments a delivery-attempt counter. If the response is lost before acknowledgement, the same command ID is redelivered after lease expiry. Acknowledgement clears the lease.
- Acknowledgement and result transitions are checked against the active credential, current process generation, command state and expiry.
- Owner command insertion checks account ownership and idempotency. `server.update` is rejected until signed-artifact verification and rollback exist.
- Rate-limit buckets are PostgreSQL-backed and keyed with a dedicated pepper; deployment must install the new systemd credential.

## Configuration

Add a high-entropy secret of at least 32 UTF-8 bytes as the systemd credential:

`/etc/plague-strike/credentials/COMMUNITY_AGENT_RATE_LIMIT_PEPPER`

The API unit loads it through `LoadCredential=`. Do not put it in `api.env`, source control or logs.

Current defaults in code: pairing lifetime 600 seconds, command lifetime 120 seconds, rate-limit window 60 seconds, heartbeat interval advertised as 15 seconds. These values are initial implementation defaults, not load-tested capacity guarantees.

## Remaining release blockers

1. The protocol and Backend now use per-command acknowledgement by `commandId`; there is no persisted numeric command sequence or acknowledgement cursor. Agent implementation must follow this contract and must not send the removed `lastAcknowledgedSequence` field.
2. The 25-second long poll currently checks PostgreSQL every 500 ms and stops when the Node HTTP adapter detects a disconnected client. This is a bounded implementation, not a proven scaling strategy; load testing or a notification-based design may be needed.
3. The 30-second delivery lease is a recovery mechanism, not proof of exactly-once execution. The Agent must durably deduplicate by `commandId` across restarts before release; duplicate delivery is expected when a response or acknowledgement is lost.
4. The Backend does not yet enforce one outstanding HTTP poll per Agent identity. The Agent must maintain one poll connection per registered server as specified by the protocol.
5. Agent binary, secure local credential storage, durable command deduplication and process supervision are not implemented.
6. Agent-side enforcement of command parameter schemas and signed server update artifacts/rollback are not implemented. `server.update` remains disabled.
7. The current heartbeat interval is fixed at 15 seconds in the handler and advertised during enrollment; central configuration remains a pre-production improvement.
8. The trusted-client-key path depends on the Node API listener stripping any inbound `x-psz-runtime-client-key` and injecting the value resolved from the socket/trusted-proxy chain; deployment must use that listener path.
9. RFC parity has been improved: the Manager protocol document now describes the implemented owner-command and credential-management routes, commandId-based acknowledgements, numeric protocolVersion fields, error envelope and Retry-After behavior. This documentation change is on the Manager repository's main branch; the corresponding commit had no GitHub Actions push runs returned when checked.
10. Concurrency, replay, migration, PostgreSQL 19 integration and load tests must pass in a real Node/PostgreSQL environment before release.

GitHub Actions were not run for this change. No build, type-check, integration-test or load-test success is claimed.
