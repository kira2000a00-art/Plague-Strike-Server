# Community VPS Agent Control Plane — Implementation Status

Status: partial Backend implementation committed; not release-ready. This document describes code present in the repository and explicitly separates remaining protocol work.

## Implemented files

- `migrations/055_community_agent_control_plane.sql`: pairing challenges, community server records, Agent credential digests, durable commands and audit events. The file was moved from the conflicting version 018 to 055 because `018_mobile_identity_providers.sql` already owns version 018.
- `migrations/056_community_agent_fencing_and_rate_limits.sql`: process-generation history, command delivery-generation binding, and PostgreSQL rate-limit buckets.
- `src/postgres-community-agent-store.ts`: PostgreSQL operations for pairing, idempotent enrollment recovery, token authentication, heartbeat updates, command polling, acknowledgements, results, rate limiting and owner command insertion.
- `src/community-agent-http-handler.ts`: HTTPS-only routes for owner pairing challenge creation and Agent enrollment, heartbeat, command polling, acknowledgement and result reporting.
- `src/community-server-owner-http-handler.ts`: authenticated owner list/detail, command queue, credential revoke and credential rotation routes.
- `migrations/067_community_agent_owner_command_rate_limit.sql`, `068_community_agent_credential_lifecycle.sql` and `069_community_agent_enrollment_recovery.sql`: provisional owner rate-limit actions, credential rotation idempotency, append-only audit trigger, and enrollment recovery bindings. These migration numbers are temporary pending cross-branch migration reconciliation.
- `ops/postgres/community-agent-runtime-grants.sql` and `ops/postgres/verify-community-agent-runtime-grants.sql`: least-privilege API-role grant fragment and database-admin-run privilege verifier. They are not yet integrated into the canonical runtime-role setup or CI.
- `src/postgres-api-runtime.ts` and `src/api-http-application.ts`: runtime composition and route registration.
- `src/server-config.ts`, `src/server.ts`, `ops/systemd/psz-api.service`: dedicated `COMMUNITY_AGENT_RATE_LIMIT_PEPPER` secret wiring.
- `src/community-agent-http-handler.test.ts`: enrollment request validation, first-response/retry status, stable identity response and no credential echo.
- `src/postgres-community-agent-owner.test.ts`: PostgreSQL enrollment retry, conflicting idempotency values, one-time challenge replay, concurrent retries, simulated lost COMMIT acknowledgement, append-only recovery records, owner isolation and credential/command concurrency coverage.
- `src/postgres-api-runtime.test.ts` and `src/server-config.test.ts`: route-mount/authentication and configuration coverage. The new and existing tests have not been executed successfully in this change.

## HTTP routes currently registered

All routes require HTTPS. Agent and owner mutation routes use JSON POST bodies; owner listing/detail routes use GET.

- `POST /v1/community-agent/pairing-challenges`: authenticated owner session; cookie sessions also require Origin and CSRF validation. Body: `serverLabel`. Returns a one-time `pszp_` pairing code.
- `POST /v1/community-agent/enroll`: idempotent pairing redemption. Body: `protocolVersion: "1"`, `pairingCode`, UUID `enrollmentIdempotencyKey`, and client-generated `agentCredential`. Before the first request, the Agent must durably store the pairing code, a UUID idempotency key, and a client-generated credential (`psza_` + 32 cryptographically random bytes encoded as base64url). It must retry with exactly the same three values until it receives a successful response, then discard the pairing code and idempotency key while retaining the credential. The server persists only SHA-256 digests and returns stable server/credential IDs; it never echoes the credential. Same key + same pairing/token digests returns the original IDs; changed values return 409. A retry after revocation returns 409 and does not reactivate the credential.
- `GET /v1/community-servers` and `GET /v1/community-servers/{id}`: authenticated owner listing and details.
- `POST /v1/community-servers/{id}/commands`: authenticated owner command queueing with idempotency.
- `POST /v1/community-servers/{id}/agent-credential/revoke`: explicit owner credential revocation.
- `POST /v1/community-servers/{id}/agent-credential/rotate`: owner credential rotation with idempotency and explicit confirmation.
- `POST /v1/community-agent/heartbeat`: Agent bearer credential; validates protocol version, process generation, sequence, process state and bounded optional telemetry.
- `POST /v1/community-agent/commands/poll`: Agent bearer credential; returns zero or one queued command.
- `POST /v1/community-agent/commands/{commandId}/ack`: accepts or rejects a delivered command for the current process generation.
- `POST /v1/community-agent/commands/{commandId}/result`: records running/succeeded/failed state and bounded diagnostic fields.

## Security properties in the current code

- Pairing codes are generated with Node cryptographic randomness. The Agent generates its own bearer credential and must persist it securely together with the enrollment idempotency key and pairing code before enrollment; PostgreSQL stores SHA-256 digests, never the plaintext credential.
- Enrollment uses a transaction-scoped advisory lock per idempotency key, checks the existing recovery record before touching the challenge, and atomically inserts the server, credential, consumed challenge, recovery binding and audit event. The recovery binding stores the code/token digests and stable resource IDs only.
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

## Remaining release blockers

1. Command polling currently responds immediately; the RFC's 25-second long-poll behavior is not implemented.
2. The authenticated owner command route is wired in this branch. End-to-end HTTP/PostgreSQL tests and restricted-role runtime verification still need to pass; `server.update` remains disabled.
3. Enrollment recovery is implemented in the API/store and migration 069, with digest-only idempotency bindings. The client-side Agent implementation must still prove it durably stores the generated credential before sending the request; concurrent retry, lost-commit-ack and PostgreSQL 19 integration tests must pass before rollout.
4. Owner credential revocation/rotation exists in the current owner API branch, but runtime PostgreSQL role grants and restricted-login verification remain incomplete.
5. Agent binary, secure local credential storage, durable command deduplication and process supervision are not implemented.
6. Agent-side enforcement of command parameter schemas and signed server update artifacts/rollback are not implemented. `server.update` remains disabled.
7. The current heartbeat interval is fixed in the handler rather than centrally configurable.
8. Concurrency, replay, migration, restricted-role, PostgreSQL 19 integration and load tests must pass in a real Node/PostgreSQL environment before release.

GitHub Actions runs for recent branch commits are failing before reporting any job steps; the GitHub job metadata contains no steps and logs are unavailable. The cause cannot be confirmed from available evidence. No build, type-check, integration-test or load-test success is claimed.
