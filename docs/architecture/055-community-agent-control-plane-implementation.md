# Community VPS Agent Control Plane — Implementation Status

Status: partial Backend implementation; not release-ready. This document describes code present in the repository and explicitly separates remaining protocol work.

## Implemented files

- `migrations/055_community_agent_control_plane.sql`: pairing challenges, community server records, Agent credential digests, durable commands and audit events. The file was moved from the conflicting version 018 to 055 because `018_mobile_identity_providers.sql` already owns version 018.
- `migrations/056_community_agent_fencing_and_rate_limits.sql`: process-generation history, command delivery-generation binding, and PostgreSQL rate-limit buckets.
- `migrations/057_community_agent_owner_command_rate_limit.sql`: extends the rate-limit action constraint for authenticated owner command creation.
- `migrations/058_community_agent_credential_revocation.sql`: adds a dedicated owner credential-revocation rate-limit action.
- `migrations/059_community_agent_credential_rotation.sql`: allows a one-time pairing challenge to target an existing community server for credential replacement.
- `src/postgres-community-agent-store.ts`: PostgreSQL operations for pairing, one-time enrollment, token authentication, owner-scoped credential revocation, atomic credential rotation through pairing redemption, heartbeat updates, command polling, acknowledgements, results, rate limiting and owner command insertion.
- `src/community-agent-http-handler.ts`: HTTPS-only HTTP routes for owner pairing challenge creation and Agent enrollment, heartbeat, command polling, acknowledgement and result reporting.
- `src/postgres-api-runtime.ts` and `src/api-http-application.ts`: runtime composition and route registration.
- `src/server-config.ts`, `src/server.ts`, `ops/systemd/psz-api.service`: dedicated `COMMUNITY_AGENT_RATE_LIMIT_PEPPER` secret wiring.
- `src/community-agent-http-handler.test.ts`: owner command authentication, enqueue, idempotency conflict, disabled update, request validation, and rate-limit coverage.
- `src/postgres-api-runtime.test.ts` and `src/server-config.test.ts`: route-mount/authentication and configuration coverage.

The PR CI workflow passed type-check, production build, the test suite, systemd checks, PostgreSQL 19 version verification, and the disposable PostgreSQL backup/restore step. This does not establish production load capacity or full end-to-end Agent operation.

## HTTP routes currently registered

All routes require HTTPS and JSON POST bodies.

- `POST /v1/community-agent/pairing-challenges`: authenticated owner session; cookie sessions also require Origin and CSRF validation. Body: `serverLabel` and optional `communityServerId`. Without the ID, the challenge creates a new server as before. With the ID, the store verifies ownership and creates a challenge targeting that existing server; response `purpose` is `credential_rotation`. The one-time `pszp_` code is returned with `Cache-Control: no-store`.
- `POST /v1/community-agent/servers/{communityServerId}/credentials/revoke`: authenticated owner session; revokes the active Agent bearer credential for that server, writes an audit event, and is idempotent. Returns 200 with `revoked` or `already_revoked`; returns 404 for a server not owned by the caller. This action is separately rate-limited.
- `POST /v1/community-agent/servers/{communityServerId}/commands`: authenticated owner session; cookie sessions also require Origin and CSRF validation. Body: `idempotencyKey`, `operation`, and optional empty `parameters` object. Supports `server.start`, `server.stop`, `server.restart`, and `server.status.refresh`; returns 202 for a new command, 200 for an exact idempotent retry, 404 for a server not owned by the caller, and 409 for an idempotency conflict. `server.update` remains disabled. Account/client command creation is rate-limited.
- `POST /v1/community-agent/enroll`: one-time pairing code redemption. Body: `protocolVersion: "1"`, `pairingCode`. For initial enrollment, creates a new server. For a rotation challenge, atomically revokes the prior active credential and inserts the replacement while preserving the existing community server ID and display name. Returns the new Agent bearer credential once with `Cache-Control: no-store`.
- `POST /v1/community-agent/heartbeat`: Agent bearer credential; validates protocol version, process generation, sequence, process state and bounded optional telemetry.
- `POST /v1/community-agent/commands/poll`: Agent bearer credential; returns zero or one queued command. Existing clients that omit `waitSeconds` retain immediate polling. Clients may request a bounded wait from 0 to 25 seconds; the handler rechecks PostgreSQL at one-second intervals, does not hold a transaction between checks, and exits when the request is cancelled. The Agent protocol client must keep at most one poll request outstanding per credential; this handler does not yet enforce a distributed poll lease across API replicas.
- `POST /v1/community-agent/commands/{commandId}/ack`: accepts or rejects a delivered command for the current process generation.
- `POST /v1/community-agent/commands/{commandId}/result`: records running/succeeded/failed state and bounded diagnostic fields.

## Security properties in the current code

- Pairing codes and Agent credentials are generated with Node cryptographic randomness; PostgreSQL stores SHA-256 digests, not raw secrets.
- Pairing redemption locks and consumes the challenge in one PostgreSQL transaction.
- Agent credentials are scoped to one community server and checked against active credential/server rows.
- Heartbeats are serialized per server; sequence numbers must increase within a generation. A previously retired generation cannot become current again.
- Command polling uses a transaction and `FOR UPDATE SKIP LOCKED`; delivery records the process generation.
- Unacknowledged `delivered` commands are reclaimed to `queued` after a 60-second delivery lease, or immediately when a new process generation takes over. Expired commands in queued/delivered/accepted/running states are terminally expired during polling.
- Acknowledgement and result transitions are checked against the active credential, current process generation, command state and expiry.
- Credential revocation locks the owned server row, revokes the active credential and writes an audit event in one transaction. Subsequent Agent authentication fails; repeated revocation is idempotent and unowned server IDs are hidden as 404.
- Credential rotation locks and revalidates the existing server owner while redeeming the one-time pairing challenge. Revocation of old active credentials, insertion of the replacement credential, challenge consumption and `agent.credential_rotated` audit event commit in one transaction. A failed redemption rolls back without revoking the old credential. Server identity and display name remain unchanged.
- Owner command insertion checks account ownership and idempotency. `server.update` is rejected until signed-artifact verification and rollback exist.
- Rate-limit buckets are PostgreSQL-backed and keyed with a dedicated pepper; deployment must install the new systemd credential.

## Configuration

Add a high-entropy secret of at least 32 UTF-8 bytes as the systemd credential:

`/etc/plague-strike/credentials/COMMUNITY_AGENT_RATE_LIMIT_PEPPER`

The API unit loads it through `LoadCredential=`. Do not put it in `api.env`, source control or logs.

Current defaults in code: pairing lifetime 600 seconds, command lifetime 120 seconds, rate-limit window 60 seconds, heartbeat interval advertised as 15 seconds. These values are initial implementation defaults, not load-tested capacity guarantees.

## Remaining release blockers

1. Long polling is opt-in and capped at 25 seconds. It checks PostgreSQL once per second and has not been load-tested; reverse-proxy idle timeouts and a distributed single-poll lease across API replicas remain unverified. The Agent client must issue only one poll at a time per credential. A 25-second server wait requires the upstream reverse proxy and client timeout to exceed 25 seconds; the deployment-specific proxy timeout has not yet been verified.
2. Owner-initiated credential revocation and server-side atomic credential rotation are implemented in migrations 058–059 and the HTTP/store layers. The replacement token is returned once over the authenticated HTTPS enrollment response. Operator-side secure transfer, atomic replacement of `/etc/plague-strike/credentials/COMMUNITY_AGENT_TOKEN`, and a controlled Agent restart still require a documented host procedure and live Linux validation. The daemon does not yet rotate its own credential file.
3. Agent binary, secure local credential storage, durable command deduplication and process supervision are not implemented. The Agent must persist a command ID before acknowledging it, deduplicate repeated deliveries by command ID, and retry an acknowledgement if its HTTP response is lost; without this Agent-side durable behavior, duplicate side effects cannot be ruled out.
4. Agent-side command parameter schemas and signed server update artifacts/rollback are not implemented. `server.update` remains disabled; the owner HTTP route currently accepts only empty parameter objects.
5. The current heartbeat interval is fixed in the handler rather than centrally configurable.
6. Concurrency, replay, migration, PostgreSQL 19 integration and load tests must pass in a real Node/PostgreSQL environment before release.

No merge or deployment is included in this PR.
