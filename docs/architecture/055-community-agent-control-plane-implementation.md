# Community VPS Agent Control Plane — Implementation Status

Status: partial Backend implementation committed; not release-ready. This document describes code present in the repository and explicitly separates remaining protocol work.

## Implemented files

- `migrations/055_community_agent_control_plane.sql`: pairing challenges, community server records, Agent credential digests, durable commands and audit events. The file was moved from the conflicting version 018 to 055 because `018_mobile_identity_providers.sql` already owns version 018.
- `migrations/056_community_agent_fencing_and_rate_limits.sql`: process-generation history, command delivery-generation binding, and PostgreSQL rate-limit buckets.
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
- `POST /v1/community-agent/commands/{commandId}/result`: records running/succeeded/failed state and bounded diagnostic fields.

## Security properties in the current code

- Pairing codes and Agent credentials are generated with Node cryptographic randomness; PostgreSQL stores SHA-256 digests, not raw secrets.
- Pairing redemption locks and consumes the challenge in one PostgreSQL transaction.
- Agent credentials are scoped to one community server and checked against active credential/server rows.
- Heartbeats are serialized per server; sequence numbers must increase within a generation. A previously retired generation cannot become current again.
- Command polling uses a transaction and `FOR UPDATE SKIP LOCKED`; delivery records the process generation.
- Acknowledgement and result transitions are checked against the active credential, current process generation, command state and expiry.
- Owner command insertion checks account ownership and idempotency. `server.update` is rejected until signed-artifact verification and rollback exist.
- Rate-limit buckets are PostgreSQL-backed and keyed with a dedicated pepper; deployment must install the new systemd credential.

## Configuration

Add a high-entropy secret of at least 32 UTF-8 bytes as the systemd credential:

`/etc/plague-strike/credentials/COMMUNITY_AGENT_RATE_LIMIT_PEPPER`

The API unit loads it through `LoadCredential=`. Do not put it in `api.env`, source control or logs.

Current defaults in code: pairing lifetime 600 seconds, command lifetime 120 seconds, rate-limit window 60 seconds, heartbeat interval advertised as 15 seconds. These values are initial implementation defaults, not load-tested capacity guarantees.

## Credential-domain boundary

Community Agent bearer credentials and `community_agent_credentials` are separate from official Dedicated Server admission credentials. The Community Agent is not the root credential helper and must not receive official server secrets, helper private keys or generic decryption privileges. The planned official-server rotation/helper boundary is documented separately in [057 — Durable Dedicated Server admission-credential rotation](057-durable-admission-credential-rotation.md); it is not implemented by this Community Agent control plane.

## Remaining release blockers

1. Command polling currently responds immediately; the RFC's 25-second long-poll behavior is not implemented.
2. Owner command insertion exists in the store, but a user-facing authenticated HTTP route for queueing Start/Stop/Restart/Status commands is not yet wired.
3. Agent credential revocation and rotation routes are not implemented.
4. Agent binary, secure local credential storage, durable command deduplication and process supervision are not implemented.
5. Agent-side enforcement of command parameter schemas and signed server update artifacts/rollback are not implemented. `server.update` remains disabled.
6. The current heartbeat interval is fixed in the handler rather than centrally configurable.
7. Concurrency, replay, migration, PostgreSQL 19 integration and load tests must pass in a real Node/PostgreSQL environment before release.

GitHub Actions were not run for this change. No build, type-check, integration-test or load-test success is claimed.
